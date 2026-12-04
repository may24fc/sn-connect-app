import { type EmployeeFilters, queryKeys } from '@/lib/query-keys';
import type { Employee, EmployeeInsert } from '@hr-portal/database';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

/** An employee row from GET /api/employees or /api/employees/[id], with its resolved department and account role. */
export type EmployeeWithIdentity = Employee & {
  department_name: string | null;
  account_role: string | null;
};

interface EmployeeListResponse {
  data: Array<EmployeeWithIdentity>;
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
}

interface UseEmployeesOptions {
  enabled?: boolean;
}

/**
 * Hook to fetch list of employees with pagination and filters
 */
export function useEmployees(
  filters: EmployeeFilters = {},
  options: UseEmployeesOptions = {}
) {
  return useQuery({
    queryKey: queryKeys.employees.list(filters),
    enabled: options.enabled ?? true,
    queryFn: async (): Promise<EmployeeListResponse> => {
      const params = new URLSearchParams();

      if (filters.search) params.append('search', filters.search);
      if (filters.userId) params.append('userId', filters.userId);
      if (filters.department) params.append('department', filters.department);
      if (filters.status) params.append('status', filters.status);
      if (filters.excludeInterns) params.append('excludeInterns', 'true');
      if (filters.page) params.append('page', filters.page.toString());
      if (filters.pageSize) params.append('pageSize', filters.pageSize.toString());

      const response = await fetch(`/api/employees?${params.toString()}`);

      if (!response.ok) {
        throw new Error('Failed to fetch employees');
      }

      return response.json();
    },
  });
}

/**
 * Hook to fetch single employee details
 */
export function useEmployee(id: string | null | undefined) {
  return useQuery({
    queryKey: queryKeys.employees.detail(id || ''),
    queryFn: async (): Promise<{ data: EmployeeWithIdentity }> => {
      if (!id) throw new Error('Employee ID is required');

      const response = await fetch(`/api/employees/${id}`);

      if (!response.ok) {
        throw new Error('Failed to fetch employee');
      }

      return response.json();
    },
    enabled: !!id,
  });
}

/**
 * Hook to create a new employee
 */
export function useCreateEmployee() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (employee: EmployeeInsert): Promise<{ data: Employee }> => {
      const response = await fetch('/api/employees', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(employee),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to create employee');
      }

      return response.json();
    },
    onSuccess: () => {
      // Invalidate all employee queries to refetch data
      queryClient.invalidateQueries({ queryKey: queryKeys.employees.all });
    },
  });
}

/**
 * Hook to update an employee
 */
export function useUpdateEmployee(id: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (updates: Partial<Employee>): Promise<{ data: Employee }> => {
      const response = await fetch(`/api/employees/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(updates),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to update employee');
      }

      return response.json();
    },
    onSuccess: () => {
      // Invalidate specific employee and all lists
      queryClient.invalidateQueries({ queryKey: queryKeys.employees.detail(id) });
      queryClient.invalidateQueries({ queryKey: queryKeys.employees.lists() });
      queryClient.invalidateQueries({ queryKey: queryKeys.milestones.all });
    },
  });
}

/**
 * Hook to delete an employee (soft delete)
 */
export function useDeleteEmployee() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string): Promise<{ success: boolean }> => {
      const response = await fetch(`/api/employees/${id}`, {
        method: 'DELETE',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to delete employee');
      }

      return response.json();
    },
    onSuccess: () => {
      // Invalidate all employee queries
      queryClient.invalidateQueries({ queryKey: queryKeys.employees.all });
    },
  });
}

export interface MyPreferredName {
  employeeId: string | null;
  firstName: string | null;
  lastName: string | null;
  preferredName: string | null;
}

/** The signed-in user's legal and preferred first name. */
export function useMyPreferredName(enabled = true) {
  return useQuery({
    queryKey: queryKeys.employees.preferredName(),
    enabled,
    queryFn: async (): Promise<MyPreferredName> => {
      const response = await fetch('/api/profile/preferred-name');

      if (!response.ok) {
        throw new Error('Failed to load preferred name');
      }

      const body = (await response.json()) as { data: MyPreferredName };
      return body.data;
    },
  });
}

/**
 * Sets or clears an employee's preferred first name (self-service, or any employee for admins).
 * Server-confirmed: the name also syncs auth metadata and intake nicknames, and fans out to
 * directory, ticket, and notification displays, so caches refresh only after the server confirms.
 */
export function useUpdatePreferredName() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      employeeId,
      preferredName,
    }: {
      employeeId: string;
      preferredName: string | null;
    }): Promise<{ data: Employee }> => {
      const response = await fetch(`/api/employees/${employeeId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preferred_name: preferredName }),
      });

      if (!response.ok) {
        const error = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(error.error || 'Failed to save preferred name');
      }

      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.employees.all });
      queryClient.invalidateQueries({ queryKey: queryKeys.directory.all });
    },
  });
}
