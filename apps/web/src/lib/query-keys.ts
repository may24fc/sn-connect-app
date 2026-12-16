/**
 * Centralized query key factory for type-safe cache management.
 *
 * This pattern provides:
 * - Type-safe query keys
 * - Consistent key structure across the app
 * - Easy cache invalidation (invalidate at any level of specificity)
 *
 * Usage:
 * - queryKeys.employees.all - invalidates ALL employee-related queries
 * - queryKeys.employees.lists() - invalidates all employee list queries
 * - queryKeys.employees.list(filters) - invalidates specific filtered list
 * - queryKeys.employees.detail(id) - invalidates specific employee detail
 */

// Filter type definitions
export interface EmployeeFilters {
  search?: string | undefined;
  userId?: string | undefined;
  department?: string | undefined;
  status?: 'active' | 'on_leave' | 'probation' | 'terminated' | undefined;
  excludeInterns?: boolean | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}

export interface DepartmentFilters {
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface DivisionFilters {
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface TaskFilters {
  search?: string;
  status?: 'pending' | 'in_progress' | 'blocked' | 'completed' | 'cancelled';
  excludeCancelled?: boolean;
  assigneeId?: string;
  projectId?: string;
  milestoneId?: string;
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  category?: string;
  tags?: string[];
  page?: number;
  pageSize?: number;
}

export type PaTaskDueStatusFilter = 'overdue' | 'on_time' | 'completed' | 'no_due_date';

export interface PaTaskFilters {
  search?: string;
  statusId?: string;
  statusScope?: 'active' | 'archive' | 'all';
  priorityId?: string;
  categoryId?: string;
  assigneeId?: string;
  dueStatus?: PaTaskDueStatusFilter;
  dueDateFrom?: string;
  dueDateTo?: string;
  dateGivenFrom?: string;
  dateGivenTo?: string;
  page?: number;
  pageSize?: number;
  sortBy?: 'updated_at' | 'due_date' | 'date_given' | 'created_at' | 'title';
  sortOrder?: 'asc' | 'desc';
}

export interface ProjectFilters {
  status?: 'planning' | 'active' | 'on_hold' | 'completed' | 'archived';
  health?: 'on_track' | 'at_risk' | 'overdue' | 'blocked';
  leadUserId?: string;
  mineOnly?: boolean;
  page?: number;
  pageSize?: number;
}

export type ProjectPoolStatus = 'claimable' | 'archived';

export interface ReportFilters {
  search?: string;
  status?: 'draft' | 'submitted' | 'approved' | 'rejected';
  archived?: 'exclude' | 'only' | 'include';
  reportType?: string;
  employeeId?: string;
  groupBy?: 'report_group' | 'hierarchy';
  parentReportId?: string;
  periodStart?: string;
  periodEnd?: string;
  periodOverlapStart?: string;
  periodOverlapEnd?: string;
  marketingReportType?: string;
  department?: string;
  page?: number;
  pageSize?: number;
}

export type InvoiceStatus = 'draft' | 'submitted' | 'approved' | 'paid' | 'rejected';

export interface InvoiceFilters {
  status?: InvoiceStatus;
  /** Matches any of these statuses. Used by screens with one bucket per tab. */
  statuses?: Array<InvoiceStatus>;
  employeeId?: string;
  /** When true, the API scopes the result to the requesting user's own employee record, regardless of role. Used on self-service pages so admin/super-admin users don't see all employees' invoices. */
  selfOnly?: boolean;
  page?: number;
  pageSize?: number;
}

export interface DocumentFilters {
  search?: string | undefined;
  employeeId?: string | undefined;
  documentType?: string | undefined;
  isConfidential?: boolean | undefined;
  page?: number | undefined;
  pageSize?: number | undefined;
}

export interface AnnouncementFilters {
  search?: string;
  status?: 'draft' | 'scheduled' | 'published' | 'expired' | 'archived';
  category?: string;
  categories?: string[];
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  readStatus?: string;
  readStatuses?: string[];
  authorId?: string;
  startDate?: string;
  endDate?: string;
  page?: number;
  pageSize?: number;
}

export interface ResourceFilters {
  search?: string;
  status?: 'draft' | 'published' | 'archived';
  category?:
    | 'onboarding'
    | 'training'
    | 'policies'
    | 'benefits'
    | 'tools'
    | 'culture'
    | 'department_specific'
    | 'forms_templates'
    | 'performance'
    | 'emergency';
  resourceType?: 'video' | 'document' | 'image' | 'link' | 'presentation' | 'interactive';
  tags?: Array<string>;
  authorId?: string;
  isFeatured?: boolean;
  isPinned?: boolean;
  startDate?: string;
  endDate?: string;
  page?: number;
  pageSize?: number;
  sortBy?: 'created_at' | 'published_at' | 'view_count' | 'title';
  sortOrder?: 'asc' | 'desc';
  folderId?: string;
}

export interface ResourceFeedFilters {
  search?: string;
  category?: string;
  resourceType?: string;
  tags?: Array<string>;
  page?: number;
  pageSize?: number;
}

export interface CollectionFilters {
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface AISourceFilters {
  search?: string;
  status?: 'scanning' | 'chunking' | 'indexing' | 'ready' | 'error';
  accessLevel?: 'all' | 'admin';
  page?: number;
  pageSize?: number;
}

export interface AnalyticsParams {
  startDate?: string;
  endDate?: string;
  department?: string;
  metric?: string;
}

export interface DashboardAnalyticsParams {
  period?: 'week' | 'month';
  departmentId?: string;
  processingStatus?: string;
  startDate?: string;
  endDate?: string;
}

export interface OnboardingProfileFilters {
  search?: string;
  status?: 'completed' | 'in_progress';
  role?: 'employee' | 'associate';
  departmentId?: string;
  startDate?: string;
  endDate?: string;
  page?: number;
  pageSize?: number;
}

export interface InternshipFilters {
  search?: string;
  status?: 'active' | 'completed' | 'terminated' | 'converted';
  school?: string;
  supervisorId?: string;
  employeeId?: string;
  page?: number;
  pageSize?: number;
}

export interface DirectoryFilters {
  search?: string;
  role?: string;
  department?: string;
  division?: string;
  status?: string;
  employmentType?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
}

export interface MilestoneFilters {
  days?: number;
  type?: 'birthday' | 'anniversary' | 'all';
}

export interface NotificationFilters {
  page?: number;
  pageSize?: number;
  isRead?: boolean | 'all';
  type?: string;
}

export interface CompanyCalendarFilters {
  start?: string;
  end?: string;
  limit?: number;
}

export interface JobFilters {
  search?: string;
  employmentType?: 'full-time' | 'part-time' | 'internship' | 'contract';
  isActive?: boolean;
  page?: number;
  pageSize?: number;
}

export interface ApplicationFiltersQuery {
  search?: string;
  status?: 'pending' | 'reviewed' | 'shortlisted' | 'interview' | 'rejected' | 'approved' | 'hired';
  jobPostingId?: string;
  sortBy?: 'created_at' | 'ai_match_score';
  minScore?: number;
  maxScore?: number;
  page?: number;
  pageSize?: number;
}

export interface TicketFilters {
  search?: string;
  team?: 'hr' | 'it';
  status?:
    | 'new'
    | 'triaged'
    | 'assigned'
    | 'in_progress'
    | 'waiting_on_user'
    | 'resolved'
    | 'closed';
  priority?: 'low' | 'medium' | 'high' | 'urgent';
  scope?: 'submitter' | 'assigned' | 'triage';
  page?: number;
  pageSize?: number;
}

export interface CrmSfoFilters {
  search?: string;
  status?: 'new' | 'for_follow_up' | 'closed' | 'lost';
  platform?: 'Meta' | 'Google Ads';
}

export interface CrmTechFilters {
  search?: string;
  stage?:
    | 'initial_contact'
    | 'requirements_gathering'
    | 'proposal_sent'
    | 'under_review'
    | 'closed_won'
    | 'closed_lost';
}

export const queryKeys = {
  // Employees
  employees: {
    all: ['employees'] as const,
    lists: () => [...queryKeys.employees.all, 'list'] as const,
    list: (filters: EmployeeFilters) => [...queryKeys.employees.lists(), filters] as const,
    details: () => [...queryKeys.employees.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.employees.details(), id] as const,
    preferredName: () => [...queryKeys.employees.all, 'preferred-name', 'me'] as const,
  },

  // Departments
  departments: {
    all: ['departments'] as const,
    lists: () => [...queryKeys.departments.all, 'list'] as const,
    list: (filters: DepartmentFilters) => [...queryKeys.departments.lists(), filters] as const,
    detail: (id: string) => [...queryKeys.departments.all, 'detail', id] as const,
  },

  divisions: {
    all: ['divisions'] as const,
    lists: () => [...queryKeys.divisions.all, 'list'] as const,
    list: (filters: DivisionFilters) => [...queryKeys.divisions.lists(), filters] as const,
    detail: (id: string) => [...queryKeys.divisions.all, 'detail', id] as const,
  },

  // Documents
  documents: {
    all: ['documents'] as const,
    lists: () => [...queryKeys.documents.all, 'list'] as const,
    list: (filters: DocumentFilters) => [...queryKeys.documents.lists(), filters] as const,
    detail: (id: string) => [...queryKeys.documents.all, 'detail', id] as const,
  },

  // Tasks
  tasks: {
    all: ['tasks'] as const,
    lists: () => [...queryKeys.tasks.all, 'list'] as const,
    list: (filters: TaskFilters) => [...queryKeys.tasks.lists(), filters] as const,
    detail: (id: string) => [...queryKeys.tasks.all, 'detail', id] as const,
    proofsAll: () => [...queryKeys.tasks.all, 'proofs'] as const,
    proofs: (taskId: string) => [...queryKeys.tasks.proofsAll(), taskId] as const,
    commentsAll: () => [...queryKeys.tasks.all, 'comments'] as const,
    comments: (taskId: string) => [...queryKeys.tasks.commentsAll(), taskId] as const,
  },

  workTracker: {
    all: ['work-tracker'] as const,
    view: (scope: 'mine' | 'team', days: 7 | 30 | 90) =>
      [...queryKeys.workTracker.all, scope, days] as const,
    requests: (scope: 'mine' | 'review') =>
      [...queryKeys.workTracker.all, 'requests', scope] as const,
  },

  // Reports
  reports: {
    all: ['reports'] as const,
    lists: () => [...queryKeys.reports.all, 'list'] as const,
    list: (filters: ReportFilters) => [...queryKeys.reports.lists(), filters] as const,
    details: () => [...queryKeys.reports.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.reports.details(), id] as const,
    weekly: (weekId: string) => [...queryKeys.reports.all, 'weekly', weekId] as const,
    marketingDeliverablesReminderRecipients: () =>
      [...queryKeys.reports.all, 'marketing-deliverables-reminder-recipients'] as const,
    analytics: (params: AnalyticsParams) =>
      [...queryKeys.reports.all, 'analytics', params] as const,
  },

  // AI Knowledge
  aiKnowledge: {
    all: ['ai-knowledge'] as const,
    sources: () => [...queryKeys.aiKnowledge.all, 'sources'] as const,
    sourcesList: (filters: AISourceFilters) =>
      [...queryKeys.aiKnowledge.sources(), 'list', filters] as const,
    source: (id: string) => [...queryKeys.aiKnowledge.sources(), id] as const,
    suggestions: () => [...queryKeys.aiKnowledge.all, 'suggestions'] as const,
    chat: () => [...queryKeys.aiKnowledge.all, 'chat'] as const,
    conversationsList: () => [...queryKeys.aiKnowledge.all, 'conversations'] as const,
    conversations: (limit: number, offset: number) =>
      [...queryKeys.aiKnowledge.conversationsList(), limit, offset] as const,
    conversationMessages: (id: string) =>
      [...queryKeys.aiKnowledge.conversationsList(), id, 'messages'] as const,
  },

  // Every unified-chat key starts with the signed-in user's id, so one account's cached titles and
  // transcripts can never be read under another account in the same browser tab.
  unifiedChat: {
    all: ['unified-chat'] as const,
    user: (userId: string) => [...queryKeys.unifiedChat.all, userId] as const,
    conversations: (userId: string) =>
      [...queryKeys.unifiedChat.user(userId), 'conversations'] as const,
    messagesFamily: (userId: string) =>
      [...queryKeys.unifiedChat.user(userId), 'messages'] as const,
    messages: (userId: string, context: string, id: string) =>
      [...queryKeys.unifiedChat.messagesFamily(userId), context, id] as const,
  },

  aiSpending: {
    all: ['ai-spending'] as const,
    access: () => [...queryKeys.aiSpending.all, 'access'] as const,
    accessGrants: () => [...queryKeys.aiSpending.all, 'access-grants'] as const,
  },

  // Dashboard
  dashboard: {
    all: ['dashboard'] as const,
    stats: () => [...queryKeys.dashboard.all, 'stats'] as const,
    activity: () => [...queryKeys.dashboard.all, 'activity'] as const,
    analytics: (params: DashboardAnalyticsParams) =>
      [...queryKeys.dashboard.all, 'analytics', params] as const,
  },

  // Performance
  performance: {
    all: ['performance'] as const,
    reviews: () => [...queryKeys.performance.all, 'reviews'] as const,
    review: (id: string) => [...queryKeys.performance.reviews(), id] as const,
    cycles: () => [...queryKeys.performance.all, 'cycles'] as const,
    cycle: (id: string) => [...queryKeys.performance.cycles(), id] as const,
    evaluationCadence: () => [...queryKeys.performance.all, 'evaluation-cadence'] as const,
    kpis: () => [...queryKeys.performance.all, 'kpis'] as const,
    kpiEvidenceAll: () => [...queryKeys.performance.all, 'kpi-evidence'] as const,
    kpiEvidence: (kpiId: string) => [...queryKeys.performance.kpiEvidenceAll(), kpiId] as const,
    okrs: () => [...queryKeys.performance.all, 'okrs'] as const,
    okrTargetEvidenceAll: () => [...queryKeys.performance.all, 'okr-target-evidence'] as const,
    okrTargetEvidence: (okrTargetId: string) =>
      [...queryKeys.performance.okrTargetEvidenceAll(), okrTargetId] as const,
    okrTargets: (okrId?: string) =>
      [...queryKeys.performance.all, 'okr-targets', okrId || 'all'] as const,
    individual: (employeeId: string) =>
      [...queryKeys.performance.all, 'individual', employeeId] as const,
    team: () => [...queryKeys.performance.all, 'team'] as const,
    fivePercentCommitments: () =>
      [...queryKeys.performance.all, 'five-percent-commitments'] as const,
    insights: {
      all: () => [...queryKeys.performance.all, 'insights'] as const,
      conversations: (evaluationKind: string) =>
        [...queryKeys.performance.insights.all(), 'conversations', evaluationKind] as const,
      conversation: (id: string) =>
        [...queryKeys.performance.insights.all(), 'conversation', id] as const,
    },
  },

  // Payroll
  payroll: {
    all: ['payroll'] as const,
    lists: () => [...queryKeys.payroll.all, 'list'] as const,
    list: (filters: InvoiceFilters) => [...queryKeys.payroll.lists(), filters] as const,
    fxRateToAud: (sourceCurrency: string) =>
      [...queryKeys.payroll.all, 'fx-rate-to-aud', sourceCurrency] as const,
    details: () => [...queryKeys.payroll.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.payroll.details(), id] as const,
    approvals: () => [...queryKeys.payroll.all, 'approvals'] as const,
    approval: (id: string) => [...queryKeys.payroll.approvals(), id] as const,
    history: () => [...queryKeys.payroll.all, 'history'] as const,
  },

  // Onboarding
  onboarding: {
    all: ['onboarding'] as const,
    progress: () => [...queryKeys.onboarding.all, 'progress'] as const,
    tasks: () => [...queryKeys.onboarding.all, 'tasks'] as const,
    checklists: () => [...queryKeys.onboarding.all, 'checklist'] as const,
    checklist: (employeeId: string) => [...queryKeys.onboarding.checklists(), employeeId] as const,
    templates: () => [...queryKeys.onboarding.all, 'template'] as const,
    template: (scope: 'employee' | 'associate') =>
      [...queryKeys.onboarding.templates(), scope] as const,
    profile: () => [...queryKeys.onboarding.all, 'profile'] as const,
    pendingApprovals: (role?: 'employee' | 'associate') =>
      [...queryKeys.onboarding.all, 'pending-approvals', role ?? 'all'] as const,
    profiles: {
      all: () => [...queryKeys.onboarding.all, 'profiles'] as const,
      list: (filters: OnboardingProfileFilters) =>
        [...queryKeys.onboarding.profiles.all(), 'list', filters] as const,
      detail: (id: string) => [...queryKeys.onboarding.profiles.all(), 'detail', id] as const,
    },
    documents: {
      all: () => [...queryKeys.onboarding.all, 'documents'] as const,
      list: (profileId?: string) =>
        [...queryKeys.onboarding.documents.all(), 'list', profileId ?? 'self'] as const,
    },
    wizard: () => [...queryKeys.onboarding.all, 'wizard'] as const,
  },

  offboarding: {
    all: ['offboarding'] as const,
    list: (employeeId?: string) =>
      [...queryKeys.offboarding.all, 'list', employeeId ?? 'all'] as const,
    me: () => [...queryKeys.offboarding.all, 'me'] as const,
    tasks: (offboardingId: string) =>
      [...queryKeys.offboarding.all, 'tasks', offboardingId] as const,
    template: () => [...queryKeys.offboarding.all, 'template', 'default'] as const,
  },

  // Probation
  probation: {
    all: ['probation'] as const,
    list: () => [...queryKeys.probation.all, 'list'] as const,
    me: () => [...queryKeys.probation.all, 'me'] as const,
  },

  internships: {
    all: ['internships'] as const,
    lists: () => [...queryKeys.internships.all, 'list'] as const,
    list: (filters: InternshipFilters) => [...queryKeys.internships.lists(), filters] as const,
    details: () => [...queryKeys.internships.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.internships.details(), id] as const,
    logs: (id: string) => [...queryKeys.internships.all, 'logs', id] as const,
    logAttachments: (id: string, logId: string) =>
      [...queryKeys.internships.all, 'logs', id, logId, 'attachments'] as const,
    evaluations: (scope: 'self' | 'admin', internshipId: string) =>
      [...queryKeys.internships.all, 'evaluations', scope, internshipId] as const,
  },

  // Announcements
  announcements: {
    all: ['announcements'] as const,
    lists: () => [...queryKeys.announcements.all, 'list'] as const,
    list: (filters: AnnouncementFilters) => [...queryKeys.announcements.lists(), filters] as const,
    details: () => [...queryKeys.announcements.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.announcements.details(), id] as const,
    drafts: () => [...queryKeys.announcements.all, 'drafts'] as const,
    scheduled: () => [...queryKeys.announcements.all, 'scheduled'] as const,
    feed: (filters: AnnouncementFilters) =>
      [...queryKeys.announcements.all, 'feed', filters] as const,
    starred: () => [...queryKeys.announcements.all, 'starred'] as const,
    analytics: (id: string) => [...queryKeys.announcements.all, 'analytics', id] as const,
    attachments: (id: string) => [...queryKeys.announcements.all, 'attachments', id] as const,
    comments: (id: string) => [...queryKeys.announcements.all, 'comments', id] as const,
  },

  resources: {
    all: ['resources'] as const,
    lists: () => [...queryKeys.resources.all, 'list'] as const,
    list: (filters: ResourceFilters) => [...queryKeys.resources.lists(), filters] as const,
    details: () => [...queryKeys.resources.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.resources.details(), id] as const,
    feed: (filters: ResourceFeedFilters) => [...queryKeys.resources.all, 'feed', filters] as const,
    featured: () => [...queryKeys.resources.all, 'featured'] as const,
    recent: () => [...queryKeys.resources.all, 'recent'] as const,
    bookmarks: () => [...queryKeys.resources.all, 'bookmarks'] as const,
    search: (query: string, filters?: Record<string, unknown>) =>
      [...queryKeys.resources.all, 'search', query, filters] as const,
    category: (category: string) => [...queryKeys.resources.all, 'category', category] as const,
    analytics: (id: string) => [...queryKeys.resources.all, 'analytics', id] as const,
    pending: () => [...queryKeys.resources.all, 'pending'] as const,
  },

  collections: {
    all: ['collections'] as const,
    lists: () => [...queryKeys.collections.all, 'list'] as const,
    list: (filters: CollectionFilters) => [...queryKeys.collections.lists(), filters] as const,
    details: () => [...queryKeys.collections.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.collections.details(), id] as const,
    resources: (id: string) => [...queryKeys.collections.all, 'resources', id] as const,
  },

  // Directory
  directory: {
    all: ['directory'] as const,
    lists: () => [...queryKeys.directory.all, 'list'] as const,
    list: (filters: DirectoryFilters) => [...queryKeys.directory.lists(), filters] as const,
    allPages: (filters: DirectoryFilters) =>
      [...queryKeys.directory.all, 'all-pages', filters] as const,
    details: () => [...queryKeys.directory.all, 'detail'] as const,
    detail: (userId: string) => [...queryKeys.directory.details(), userId] as const,
    export: (filters: DirectoryFilters) => [...queryKeys.directory.all, 'export', filters] as const,
  },

  // Profile Change Requests
  profileChangeRequests: {
    all: ['profile-change-requests'] as const,
    lists: () => [...queryKeys.profileChangeRequests.all, 'list'] as const,
    list: (filters: { employeeId?: string; status?: string; page?: number }) =>
      [...queryKeys.profileChangeRequests.lists(), filters] as const,
    pending: () => [...queryKeys.profileChangeRequests.all, 'pending'] as const,
  },

  // Milestones (Birthdays & Anniversaries)
  milestones: {
    all: ['milestones'] as const,
    lists: () => [...queryKeys.milestones.all, 'list'] as const,
    list: (filters: MilestoneFilters) => [...queryKeys.milestones.lists(), filters] as const,
  },

  // Notifications
  notifications: {
    all: ['notifications'] as const,
    lists: () => [...queryKeys.notifications.all, 'list'] as const,
    list: (filters: NotificationFilters) => [...queryKeys.notifications.lists(), filters] as const,
    unreadCount: () => [...queryKeys.notifications.all, 'unread-count'] as const,
    detail: (id: string) => [...queryKeys.notifications.all, 'detail', id] as const,
  },

  // Pending Approvals (Dashboard)
  pendingApprovals: {
    all: ['pending-approvals'] as const,
    counts: () => [...queryKeys.pendingApprovals.all, 'counts'] as const,
  },

  // Job Postings
  jobs: {
    all: ['jobs'] as const,
    lists: () => [...queryKeys.jobs.all, 'list'] as const,
    list: (filters: JobFilters) => [...queryKeys.jobs.lists(), filters] as const,
    archived: (search?: string) => [...queryKeys.jobs.all, 'archived', search] as const,
    details: () => [...queryKeys.jobs.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.jobs.details(), id] as const,
  },

  // Job Applications
  applications: {
    all: ['applications'] as const,
    lists: () => [...queryKeys.applications.all, 'list'] as const,
    list: (filters: ApplicationFiltersQuery) =>
      [...queryKeys.applications.lists(), filters] as const,
    details: () => [...queryKeys.applications.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.applications.details(), id] as const,
  },

  ats: {
    all: ['ats'] as const,
    access: () => [...queryKeys.ats.all, 'access'] as const,
    accessGrants: () => [...queryKeys.ats.all, 'access-grants'] as const,
  },

  paTasks: {
    all: ['pa-tasks'] as const,
    lists: () => [...queryKeys.paTasks.all, 'list'] as const,
    list: (filters: PaTaskFilters) => [...queryKeys.paTasks.lists(), filters] as const,
    detail: (id: string) => [...queryKeys.paTasks.all, 'detail', id] as const,
    attachments: (taskId: string) => [...queryKeys.paTasks.all, 'attachments', taskId] as const,
    bootstrap: () => [...queryKeys.paTasks.all, 'bootstrap'] as const,
    statuses: () => [...queryKeys.paTasks.all, 'statuses'] as const,
    priorities: () => [...queryKeys.paTasks.all, 'priorities'] as const,
    categories: () => [...queryKeys.paTasks.all, 'categories'] as const,
    access: () => [...queryKeys.paTasks.all, 'access'] as const,
    accessGrants: () => [...queryKeys.paTasks.all, 'access-grants'] as const,
    assignableUsers: () => [...queryKeys.paTasks.all, 'assignable-users'] as const,
  },

  // Tickets
  tickets: {
    all: ['tickets'] as const,
    lists: () => [...queryKeys.tickets.all, 'list'] as const,
    list: (filters: TicketFilters) => [...queryKeys.tickets.lists(), filters] as const,
    details: () => [...queryKeys.tickets.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.tickets.details(), id] as const,
    assignees: () => [...queryKeys.tickets.all, 'assignees'] as const,
    attachments: (id: string) => [...queryKeys.tickets.all, 'attachments', id] as const,
    commentsAll: () => [...queryKeys.tickets.all, 'comments'] as const,
    comments: (id: string) => [...queryKeys.tickets.commentsAll(), id] as const,
  },

  crm: {
    all: ['crm'] as const,
    access: () => [...queryKeys.crm.all, 'access'] as const,
    accessGrants: (tracker?: 'meta_leads' | 'google_ads_leads' | 'sn_tech_inquiries') =>
      [...queryKeys.crm.all, 'access-grants', tracker ?? 'all'] as const,
    sfo: {
      all: () => [...queryKeys.crm.all, 'sfo'] as const,
      list: (filters: CrmSfoFilters) => [...queryKeys.crm.sfo.all(), 'list', filters] as const,
      detail: (id: string) => [...queryKeys.crm.sfo.all(), 'detail', id] as const,
    },
    tech: {
      all: () => [...queryKeys.crm.all, 'tech'] as const,
      list: (filters: CrmTechFilters) => [...queryKeys.crm.tech.all(), 'list', filters] as const,
      detail: (id: string) => [...queryKeys.crm.tech.all(), 'detail', id] as const,
    },
  },

  marketing: {
    all: ['marketing'] as const,
    adSpend: {
      all: () => [...queryKeys.marketing.all, 'ad-spend'] as const,
      access: () => [...queryKeys.marketing.adSpend.all(), 'access'] as const,
      /** The admin people view of every platform grant (`GET /api/marketing/access-grants?view=people`). */
      accessGrants: () => [...queryKeys.marketing.adSpend.all(), 'access-grants'] as const,
    },
  },

  revenueForecast: {
    all: ['revenue-forecast'] as const,
    access: () => [...queryKeys.revenueForecast.all, 'access'] as const,
    accessGrants: () => [...queryKeys.revenueForecast.all, 'access-grants'] as const,
    /** Entries family: prefix of every per-year and unfiltered entries query. */
    entriesAll: () => [...queryKeys.revenueForecast.all, 'entries'] as const,
    entries: (year?: number) => [...queryKeys.revenueForecast.entriesAll(), year ?? 'all'] as const,
    /** Goals family: prefix of every per-year and unfiltered goals query. */
    goalsAll: () => [...queryKeys.revenueForecast.all, 'goals'] as const,
    goals: (year?: number) => [...queryKeys.revenueForecast.goalsAll(), year ?? 'all'] as const,
  },

  uhp: {
    all: ['uhp'] as const,
    access: () => [...queryKeys.uhp.all, 'access'] as const,
    accessGrantsAll: () => [...queryKeys.uhp.all, 'access-grants'] as const,
    accessGrants: (module?: 'client_tracker' | 'portal_reminders' | 'volume_points') =>
      [...queryKeys.uhp.accessGrantsAll(), module ?? 'all'] as const,
    /** Outreach Tracker client lists for every filter combination. */
    clientsAll: () => [...queryKeys.uhp.all, 'clients'] as const,
    clients: (filters?: Record<string, string>) =>
      [...queryKeys.uhp.clientsAll(), filters ?? {}] as const,
    clientDetails: () => [...queryKeys.uhp.all, 'client'] as const,
    client: (id: string) => [...queryKeys.uhp.clientDetails(), id] as const,
    clientMetricsAll: () => [...queryKeys.uhp.all, 'client-metrics'] as const,
    clientMetrics: (from?: string, to?: string) =>
      [...queryKeys.uhp.clientMetricsAll(), from ?? '', to ?? ''] as const,
    reminders: () => [...queryKeys.uhp.all, 'reminders'] as const,
    /** Volume Points family: summary and entries for every loaded period. */
    volumePoints: () => [...queryKeys.uhp.all, 'volume-points'] as const,
    volumePointsPeriod: (fromMonth: string, toMonth: string) =>
      [...queryKeys.uhp.volumePoints(), fromMonth, toMonth] as const,
  },

  // Ticket Handlers
  ticketHandlers: {
    all: ['ticket-handlers'] as const,
    list: () => [...queryKeys.ticketHandlers.all, 'list'] as const,
    me: () => [...queryKeys.ticketHandlers.all, 'me'] as const,
  },

  // Company Calendar (read-only Google Calendar via Service Account)
  companyPulse: {
    all: ['company-pulse'] as const,
    events: (filters: CompanyCalendarFilters = {}) =>
      [...queryKeys.companyPulse.all, 'events', filters] as const,
  },

  // Projects (Associate Project Tracker)
  projects: {
    all: ['projects'] as const,
    lists: () => [...queryKeys.projects.all, 'list'] as const,
    list: (filters: ProjectFilters) => [...queryKeys.projects.lists(), filters] as const,
    details: () => [...queryKeys.projects.all, 'detail'] as const,
    detail: (id: string) => [...queryKeys.projects.details(), id] as const,
    documentation: (projectId: string) =>
      [...queryKeys.projects.all, 'documentation', projectId] as const,
    milestones: (projectId: string) =>
      [...queryKeys.projects.all, 'milestones', projectId] as const,
    leadCandidates: (userId: string) =>
      [...queryKeys.projects.all, 'lead-candidates', userId] as const,
    invitations: () => [...queryKeys.projects.all, 'invitations'] as const,
    myInvitations: (userId: string) =>
      [...queryKeys.projects.invitations(), 'mine', userId] as const,
    projectInvitations: (projectId: string) =>
      [...queryKeys.projects.invitations(), 'project', projectId] as const,
    contributorCandidatesFor: (projectId: string) =>
      [...queryKeys.projects.all, 'contributor-candidates', projectId] as const,
    contributorCandidates: (projectId: string, search: string) =>
      [...queryKeys.projects.contributorCandidatesFor(projectId), search] as const,
    checklist: (milestoneId: string) =>
      [...queryKeys.projects.all, 'checklist', milestoneId] as const,
    pools: () => [...queryKeys.projects.all, 'pool'] as const,
    pool: (status: ProjectPoolStatus = 'claimable') =>
      [...queryKeys.projects.pools(), status] as const,
    poolCount: (status: ProjectPoolStatus = 'claimable') =>
      [...queryKeys.projects.pools(), 'count', status] as const,
  },

  adminProjects: {
    all: ['admin-projects'] as const,
    overview: () => [...queryKeys.adminProjects.all, 'overview'] as const,
  },

  leaderboard: {
    all: ['leaderboard'] as const,
    list: (scope: string, period: string) => [...queryKeys.leaderboard.all, scope, period] as const,
  },

  bingo: {
    all: ['bingo'] as const,
    current: () => [...queryKeys.bingo.all, 'current'] as const,
    partners: () => [...queryKeys.bingo.all, 'partners'] as const,
    adminSummary: (cycleId: string | null) =>
      [...queryKeys.bingo.all, 'admin-summary', cycleId ?? 'current'] as const,
  },

  christmasTree: {
    all: ['christmas-tree'] as const,
    current: () => [...queryKeys.christmasTree.all, 'current'] as const,
  },

  gamification: {
    all: ['gamification'] as const,
    mastery: (userId: string) => [...queryKeys.gamification.all, 'mastery', userId] as const,
    badges: (userId: string) => [...queryKeys.gamification.all, 'badges', userId] as const,
    featuredMastery: (userId: string) =>
      [...queryKeys.gamification.all, 'featured-mastery', userId] as const,
  },

  system: {
    all: ['system'] as const,
    health: () => [...queryKeys.system.all, 'health'] as const,
  },
} as const;

// Type helpers for query key extraction
export type QueryKeys = typeof queryKeys;
