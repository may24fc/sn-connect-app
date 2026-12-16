import { toApiError } from '@/lib/api-error';
import { requestInvalidate } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

export interface DirectoryFilters {
  search?: string;
  role?: string;
  roles?: string[];
  department?: string;
  departments?: string[];
  division?: string;
  divisions?: string[];
  status?: string;
  employmentType?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  page?: number;
  pageSize?: number;
  excludeTerminated?: boolean;
  /** Include former employees. Intended for historical, cycle-scoped views. */
  includeTerminated?: boolean;
  /** Only include accounts created on or before this ISO date (YYYY-MM-DD). */
  createdThrough?: string;
  /** Apply the workforce roster policy for this performance cycle. */
  performanceCycleId?: string;
  /** Restrict results to these users (used to resolve already-selected people). */
  userIds?: string[];
}

export interface DirectoryEntry {
  user_id: string;
  employee_id: string | null;
  avatar_url: string | null;
  full_name: string;
  first_name: string | null;
  middle_name: string | null;
  last_name: string | null;
  preferred_name?: string | null;
  role: string;
  department_name: string | null;
  department_id: string | null;
  division_name: string | null;
  division_id: string | null;
  position: string | null;
  status: string | null;
  employment_type: string | null;
  start_date: string | null;
  email: string | null;
  /** Admin-only fields below are read from `employees` under RLS, never from the directory view. */
  contact_number: string | null;
  internship_id: string | null;
  internship_status: string | null;
  pending_changes_count: number | null;
  date_terminated: string | null;
  /** Admin-entered comment on a terminated entry; only set for terminated rows. */
  termination_reason?: string | null;
}

export interface DirectoryResponse {
  data: DirectoryEntry[];
  metadata: {
    total: number;
    active: number;
    interns: number;
    onLeave: number;
    probation: number;
    terminated: number;
    availableRoles: string[];
  };
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

/** Fetches one page of the admin directory. `signal` aborts the request. */
export async function fetchDirectoryPage(
  filters: DirectoryFilters,
  signal?: AbortSignal
): Promise<DirectoryResponse> {
  const params = new URLSearchParams();
  if (filters.search) params.append('search', filters.search);
  if (filters.role) params.append('role', filters.role);
  if (filters.roles?.length) params.append('roles', filters.roles.join(','));
  if (filters.department) params.append('department', filters.department);
  if (filters.departments?.length) params.append('departments', filters.departments.join(','));
  if (filters.division) params.append('division', filters.division);
  if (filters.divisions?.length) params.append('divisions', filters.divisions.join(','));
  if (filters.status) params.append('status', filters.status);
  if (filters.employmentType) params.append('employment_type', filters.employmentType);
  if (filters.sortBy) params.append('sort_by', filters.sortBy);
  if (filters.sortOrder) params.append('sort_order', filters.sortOrder);
  if (filters.page) params.append('page', String(filters.page));
  if (filters.pageSize) params.append('page_size', String(filters.pageSize));
  if (filters.excludeTerminated) params.append('exclude_terminated', 'true');
  if (filters.includeTerminated) params.append('include_terminated', 'true');
  if (filters.createdThrough) params.append('created_through', filters.createdThrough);
  if (filters.performanceCycleId) {
    params.append('performance_cycle_id', filters.performanceCycleId);
  }
  if (filters.userIds?.length) params.append('user_ids', filters.userIds.join(','));

  const query = params.toString();
  const response = await fetch(
    `/api/directory${query ? `?${query}` : ''}`,
    signal ? { signal } : undefined
  );

  if (!response.ok) {
    const error = await response.json().catch(() => ({ error: 'Failed to fetch directory' }));
    throw new Error(error.error || 'Failed to fetch directory');
  }

  return response.json();
}

/** The server caps a directory page at 100 rows. */
const ALL_PAGES_SIZE = 100;
/** A safety stop: 1,000 people. Past it the result is flagged as truncated. */
const ALL_PAGES_MAX = 10;

export interface DirectoryAllPages {
  entries: Array<DirectoryEntry>;
  /** Fewer people were loaded than the directory says match (page cap, or an upstream gap). */
  truncated: boolean;
}

/**
 * Reads every page of a directory search (up to a cap), for pickers that must apply a rule
 * the directory API cannot filter on, so no eligible person is cut off by paging.
 *
 * The page loop stops as soon as its query is superseded (React Query aborts `signal` when the
 * search term changes or the picker closes), so abandoned searches stop paging. It reports
 * `truncated` when the cap was reached or when fewer unique people arrived than the last page's
 * `pagination.total`, so the caller can say the list may be incomplete instead of implying it
 * is complete.
 */
export function useDirectoryAllPages(
  filters: Omit<DirectoryFilters, 'page' | 'pageSize'> = {},
  options: { enabled?: boolean } = {}
) {
  return useQuery({
    queryKey: queryKeys.directory.allPages(filters),
    enabled: options.enabled ?? true,
    queryFn: async ({ signal }): Promise<DirectoryAllPages> => {
      const byUserId = new Map<string, DirectoryEntry>();
      let totalPages = 1;
      let reportedTotal = 0;
      for (let page = 1; page <= Math.min(totalPages, ALL_PAGES_MAX); page += 1) {
        signal.throwIfAborted();
        const response = await fetchDirectoryPage(
          { ...filters, page, pageSize: ALL_PAGES_SIZE },
          signal
        );
        for (const entry of response.data) byUserId.set(entry.user_id, entry);
        totalPages = response.pagination.totalPages;
        reportedTotal = response.pagination.total;
      }
      return {
        entries: [...byUserId.values()],
        truncated: totalPages > ALL_PAGES_MAX || byUserId.size < reportedTotal,
      };
    },
  });
}

export function useDirectory(filters: DirectoryFilters = {}, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: queryKeys.directory.list(filters),
    enabled: options.enabled ?? true,
    queryFn: () => fetchDirectoryPage(filters),
  });
}

export function useDirectoryExport(filters: DirectoryFilters = {}) {
  const exportFile = async (format: 'csv' | 'xlsx') => {
    const params = new URLSearchParams();
    params.append('format', format);
    if (filters.role) params.append('role', filters.role);
    if (filters.roles?.length) params.append('roles', filters.roles.join(','));
    if (filters.department) params.append('department', filters.department);
    if (filters.departments?.length) params.append('departments', filters.departments.join(','));
    if (filters.division) params.append('division', filters.division);
    if (filters.divisions?.length) params.append('divisions', filters.divisions.join(','));
    if (filters.status) params.append('status', filters.status);

    const response = await fetch(`/api/directory/export?${params.toString()}`);
    if (!response.ok) {
      throw await toApiError(response, `Failed to export directory as ${format.toUpperCase()}`);
    }

    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `employee-directory-${new Date().toISOString().split('T')[0]}.${format}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return {
    exportCsv: () => exportFile('csv'),
    exportExcel: () => exportFile('xlsx'),
  };
}

// ─── Directory Detail ────────────────────────────────────────────────

/** Personal, payment and internship fields: only the admin detail route returns these. */
export interface DirectoryDetailEntry extends DirectoryEntry {
  birthday: string | null;
  nationality: string | null;
  education: string | null;
  address: string | null;
  city: string | null;
  province: string | null;
  postal_code: string | null;
  linkedin_profile_url: string | null;
  emergency_contact_name: string | null;
  emergency_contact_number: string | null;
  emergency_contact_relationship: string | null;
  personal_email: string | null;
  payment_bank_name?: string | null;
  payment_account_name: string | null;
  payment_account_number: string | null;
  payment_email: string | null;
  payment_phone_number: string | null;
  payment_address: string | null;
  payment_city: string | null;
  payment_province: string | null;
  payment_zipcode: string | null;
  completed_hours: number | null;
  required_hours: number | null;
  school: string | null;
  program: string | null;
  pending_change_requests: Array<{
    id: string;
    changes: Record<string, { old: string | null; new: string | null }>;
    requested_at: string;
    status: string;
    review_note: string | null;
    reviewed_at: string | null;
    reviewed_by: string | null;
  }>;
}

export interface DirectoryDetailResponse {
  data: DirectoryDetailEntry;
}

export function useDirectoryDetail(userId: string) {
  return useQuery({
    queryKey: queryKeys.directory.detail(userId),
    queryFn: async (): Promise<DirectoryDetailResponse> => {
      const response = await fetch(`/api/directory/${userId}`);
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Failed to fetch employee' }));
        throw new Error(error.error || 'Failed to fetch employee');
      }
      return response.json();
    },
    enabled: !!userId,
  });
}

// ─── Profile Change Requests ─────────────────────────────────────────

export interface ProfileChangeRequest {
  id: string;
  employee_id: string;
  requested_by: string;
  reviewed_by: string | null;
  status: 'pending' | 'approved' | 'rejected';
  changes: Record<string, { old: string | null; new: string | null }>;
  review_note: string | null;
  requested_at: string;
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProfileChangeRequestsResponse {
  data: ProfileChangeRequest[];
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

export function useProfileChangeRequests(
  filters: {
    employeeId?: string;
    status?: string;
    page?: number;
    pageSize?: number;
  } = {}
) {
  return useQuery({
    queryKey: queryKeys.profileChangeRequests.list(filters),
    queryFn: async (): Promise<ProfileChangeRequestsResponse> => {
      const params = new URLSearchParams();
      if (filters.employeeId) params.append('employee_id', filters.employeeId);
      if (filters.status) params.append('status', filters.status);
      if (filters.page) params.append('page', String(filters.page));
      if (filters.pageSize) params.append('page_size', String(filters.pageSize));

      const query = params.toString();
      const response = await fetch(`/api/profile-change-requests${query ? `?${query}` : ''}`);
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Failed to fetch' }));
        throw new Error(error.error || 'Failed to fetch change requests');
      }
      return response.json();
    },
  });
}

export function useCreateProfileChangeRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: {
      employee_id: string;
      changes: Record<string, { old: string | null; new: string | null }>;
    }) => {
      const response = await fetch('/api/profile-change-requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Failed to create' }));
        throw new Error(error.error || 'Failed to create change request');
      }
      return response.json();
    },
    onSuccess: () => {
      requestInvalidate(queryClient, [queryKeys.profileChangeRequests.all]);
      requestInvalidate(queryClient, [queryKeys.directory.all]);
    },
  });
}

export function useReviewProfileChangeRequest() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: {
      id: string;
      action: 'approve' | 'reject';
      review_note?: string | undefined;
    }) => {
      const { id, ...body } = payload;
      const response = await fetch(`/api/profile-change-requests/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Failed to review' }));
        throw new Error(error.error || 'Failed to review change request');
      }
      return response.json();
    },
    onSuccess: () => {
      requestInvalidate(queryClient, [queryKeys.profileChangeRequests.all]);
      requestInvalidate(queryClient, [queryKeys.directory.all]);
      requestInvalidate(queryClient, [queryKeys.employees.all]);
    },
  });
}
