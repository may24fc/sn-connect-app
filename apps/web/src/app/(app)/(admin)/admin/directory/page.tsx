'use client';

import { InviteUserModal } from '@/components/admin/InviteUserModal';
import { ManageDepartmentLeadsDialog } from '@/components/admin/ManageDepartmentLeadsDialog';
import { TerminationReasonField } from '@/components/admin/TerminationReasonField';
import {
  FILTER_ALL_VALUE,
  FilterSearchInput,
  FilterSelect,
} from '@/components/data-display/FilterControls';
import { PaginationBar } from '@/components/data-display/PaginationBar';
import { SortableTableHead } from '@/components/data-display/SortableTableHead';
import { StatCard, StatCardGrid } from '@/components/data-display/StatCard';
import { PersonSearchSelect } from '@/components/people/PersonSearchSelect';
import { useAuth } from '@/contexts/AuthContext';
import { useCreateDepartment, useDepartments } from '@/hooks/useDepartments';
import { useDirectory, useDirectoryExport } from '@/hooks/useDirectory';
import type { DirectoryEntry, DirectoryFilters, DirectoryResponse } from '@/hooks/useDirectory';
import { useCreateDivision, useDivisions } from '@/hooks/useDivisions';
import { useEmployee } from '@/hooks/useEmployees';
import { getErrorMessage } from '@/lib/api-error';
import { beginOptimistic, canRollback, settleOptimistic } from '@/lib/mutation-helpers';
import { queryKeys } from '@/lib/query-keys';
import { PREFERRED_NAME_MAX_LENGTH, buildPreferredDisplayName } from '@/lib/user-display';
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CountBadge,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  Label,
  MultiSelectFilter,
  PageTitle,
  RowActionsTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@hr-portal/ui';
import { useToast } from '@hr-portal/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  BookOpen,
  CalendarClock,
  Clock,
  Download,
  Eye,
  Pencil,
  Plus,
  RotateCcw,
  Save,
  Target,
  Trash2,
  UserCheck,
  UserMinus,
  UserPlus,
  UserX,
  Users,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ReactNode, useState } from 'react';

const DIRECTORY_STATUS_OPTIONS = [
  { value: 'active', label: 'Active' },
  { value: 'inactive', label: 'Inactive' },
  { value: 'probation', label: 'Probation' },
  { value: 'on_leave', label: 'On Leave' },
  { value: 'terminated', label: 'Terminated' },
];

const DIRECTORY_EMPLOYMENT_TYPE_OPTIONS = [
  { value: 'regular', label: 'Regular' },
  { value: 'probationary', label: 'Probationary' },
  { value: 'associate', label: 'Associate' },
  { value: 'project_based', label: 'Project Based' },
];

/** Mutation family shared by every directory-list mutation on this page. */
const DIRECTORY_FAMILY = queryKeys.directory.all;
const DIRECTORY_RECONCILE = [queryKeys.directory.all, queryKeys.employees.all];

function getInitials(name: string): string {
  return name
    .split(' ')
    .map((n: string) => n[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
}

function getStatusBadgeVariant(
  status: string | null
): 'default' | 'secondary' | 'destructive' | 'outline' {
  switch (status) {
    case 'active':
      return 'default';
    case 'inactive':
      return 'secondary';
    case 'on_leave':
      return 'secondary';
    case 'terminated':
      return 'destructive';
    case 'probation':
      return 'outline';
    default:
      return 'secondary';
  }
}

function formatDate(dateStr: string | null): string {
  if (!dateStr) return '—';
  return new Date(dateStr).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function isManageableDirectoryEntry(entry: DirectoryEntry): boolean {
  return (
    entry.role === 'employee' ||
    entry.role === 'associate' ||
    entry.role === 'admin' ||
    entry.role === 'super_admin'
  );
}

export default function AdminDirectoryPage(): ReactNode {
  const router = useRouter();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const isAdminOrSuperAdmin = user?.role === 'admin' || user?.role === 'super_admin';
  const isSuperAdmin = user?.role === 'super_admin';
  const [search, setSearch] = useState('');
  const [roleFilters, setRoleFilters] = useState<string[]>([]);
  const [departmentFilters, setDepartmentFilters] = useState<string[]>([]);
  const [divisionFilters, setDivisionFilters] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState('');
  const [employmentTypeFilter, setEmploymentTypeFilter] = useState('');
  const [sortBy, setSortBy] = useState('full_name');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const pageSize = 20;
  const [inviteLeadershipOpen, setInviteLeadershipOpen] = useState(false);
  const [manageDepartmentLeadsOpen, setManageDepartmentLeadsOpen] = useState(false);

  // Tab state
  const [activeTab, setActiveTab] = useState<'active' | 'former'>('active');

  // Terminate employee state
  const [terminateDialogOpen, setTerminateDialogOpen] = useState(false);
  const [employeeToTerminate, setEmployeeToTerminate] = useState<DirectoryEntry | null>(null);
  const [terminateReason, setTerminateReason] = useState('');
  const [deactivateDialogOpen, setDeactivateDialogOpen] = useState(false);
  const [employeeToDeactivate, setEmployeeToDeactivate] = useState<DirectoryEntry | null>(null);

  // Restore employee state
  const [restoreDialogOpen, setRestoreDialogOpen] = useState(false);
  const [employeeToRestore, setEmployeeToRestore] = useState<DirectoryEntry | null>(null);

  // Edit termination details (date + comment) state
  const [terminationDateDialogOpen, setTerminationDateDialogOpen] = useState(false);
  const [employeeToEditTermination, setEmployeeToEditTermination] = useState<DirectoryEntry | null>(
    null
  );
  const [editTerminationDate, setEditTerminationDate] = useState('');
  const [editTerminationReason, setEditTerminationReason] = useState('');

  // Permanent delete state
  const [permanentDeleteDialogOpen, setPermanentDeleteDialogOpen] = useState(false);
  const [employeeToDelete, setEmployeeToDelete] = useState<DirectoryEntry | null>(null);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');

  // Edit employee state
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [employeeToEdit, setEmployeeToEdit] = useState<DirectoryEntry | null>(null);
  const [editFirstName, setEditFirstName] = useState('');
  const [editLastName, setEditLastName] = useState('');
  const [editPreferredName, setEditPreferredName] = useState('');
  const [editDepartment, setEditDepartment] = useState('');
  const [editDivision, setEditDivision] = useState('');
  const [editPosition, setEditPosition] = useState('');
  // The manager lives on the employee record (not the directory view); only send it once changed.
  const [editManagerId, setEditManagerId] = useState<string | null>(null);
  const [editManagerTouched, setEditManagerTouched] = useState(false);
  const editEmployeeQuery = useEmployee(editDialogOpen ? employeeToEdit?.employee_id : null);
  const savedManagerId = editEmployeeQuery.data?.data?.immediate_head ?? null;
  const effectiveManagerId = editManagerTouched ? editManagerId : savedManagerId;
  const [editStartDate, setEditStartDate] = useState('');
  const [showCreateDepartmentForm, setShowCreateDepartmentForm] = useState(false);
  const [newDepartmentName, setNewDepartmentName] = useState('');
  const [createDepartmentError, setCreateDepartmentError] = useState('');
  const [showCreateDivisionForm, setShowCreateDivisionForm] = useState(false);
  const [newDivisionName, setNewDivisionName] = useState('');
  const [createDivisionError, setCreateDivisionError] = useState('');
  const { addToast } = useToast();
  const {
    data: departmentsData,
    isLoading: departmentsLoading,
    isError: departmentsIsError,
    refetch: refetchDepartments,
  } = useDepartments({ page: 1, pageSize: 200 });
  const {
    data: divisionsData,
    isLoading: divisionsLoading,
    isError: divisionsIsError,
    refetch: refetchDivisions,
  } = useDivisions({ page: 1, pageSize: 200 });
  const createDepartmentMutation = useCreateDepartment();
  const createDivisionMutation = useCreateDivision();

  const updateDirectoryEntries = (update: (entry: DirectoryEntry) => DirectoryEntry) => {
    queryClient.setQueriesData<DirectoryResponse>({ queryKey: ['directory'] }, (current) =>
      current ? { ...current, data: current.data.map(update) } : current
    );
  };

  const terminateEmployeeMutation = useMutation({
    mutationKey: DIRECTORY_FAMILY,
    mutationFn: async ({ entry, reason }: { entry: DirectoryEntry; reason: string }) => {
      const trimmedReason = reason.trim();
      const response = await fetch(`/api/users/${entry.user_id}`, {
        method: 'DELETE',
        ...(trimmedReason
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ termination_reason: trimmedReason }),
            }
          : {}),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Failed to terminate account' }));
        throw new Error(error.error || 'Failed to terminate account');
      }
      return response.json();
    },
    onSuccess: () => {
      setTerminateDialogOpen(false);
      setEmployeeToTerminate(null);
      setTerminateReason('');
      addToast({ title: 'Employee terminated', variant: 'success' });
    },
    onError: () => {
      addToast({ title: 'Failed to terminate account', variant: 'error' });
    },
    onSettled: () => {
      void settleOptimistic(queryClient, DIRECTORY_FAMILY, DIRECTORY_RECONCILE);
    },
  });

  const restoreEmployeeMutation = useMutation({
    mutationKey: DIRECTORY_FAMILY,
    mutationFn: async (entry: DirectoryEntry) => {
      const response = await fetch(`/api/users/${entry.user_id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'active' }),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Failed to restore account' }));
        throw new Error(error.error || 'Failed to restore account');
      }
      return response.json();
    },
    onMutate: async (entry) => {
      const token = beginOptimistic(queryClient, DIRECTORY_FAMILY);
      await queryClient.cancelQueries({ queryKey: ['directory'] });
      const previousDirectory = queryClient.getQueriesData<DirectoryResponse>({
        queryKey: ['directory'],
      });
      updateDirectoryEntries((current) =>
        current.user_id === entry.user_id ? { ...current, status: 'active' } : current
      );
      return { previousDirectory, token };
    },
    onSuccess: () => {
      setRestoreDialogOpen(false);
      setEmployeeToRestore(null);
      addToast({ title: 'Employee restored to active', variant: 'success' });
    },
    onError: (_error, _entry, context) => {
      if (context && canRollback(queryClient, DIRECTORY_FAMILY, context.token)) {
        for (const [queryKey, data] of context.previousDirectory) {
          queryClient.setQueryData(queryKey, data);
        }
      }
      addToast({ title: 'Failed to restore account', variant: 'error' });
    },
    onSettled: () => {
      void settleOptimistic(queryClient, DIRECTORY_FAMILY, DIRECTORY_RECONCILE);
    },
  });

  // Server-validated inline edit of an already-terminated record: optimistic with rollback.
  const updateTerminationDetailsMutation = useMutation({
    mutationKey: DIRECTORY_FAMILY,
    mutationFn: async ({
      entry,
      date,
      reason,
    }: {
      entry: DirectoryEntry;
      date?: string;
      reason?: string | null;
    }) => {
      const response = await fetch(`/api/users/${entry.user_id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(date !== undefined ? { date_terminated: date } : {}),
          ...(reason !== undefined ? { termination_reason: reason } : {}),
        }),
      });
      if (!response.ok) {
        const error = await response
          .json()
          .catch(() => ({ error: 'Failed to update termination details' }));
        throw new Error(error.error || 'Failed to update termination details');
      }
      return response.json();
    },
    onMutate: async ({ entry, date, reason }) => {
      const token = beginOptimistic(queryClient, DIRECTORY_FAMILY);
      await queryClient.cancelQueries({ queryKey: ['directory'] });
      const previousDirectory = queryClient.getQueriesData<DirectoryResponse>({
        queryKey: ['directory'],
      });
      updateDirectoryEntries((current) =>
        current.user_id === entry.user_id
          ? {
              ...current,
              ...(date !== undefined ? { date_terminated: `${date}T12:00:00.000Z` } : {}),
              ...(reason !== undefined ? { termination_reason: reason } : {}),
            }
          : current
      );
      closeTerminationDateDialog();
      return { previousDirectory, token };
    },
    onSuccess: () => {
      addToast({ title: 'Termination details updated', variant: 'success' });
    },
    onError: (error, _variables, context) => {
      if (context && canRollback(queryClient, DIRECTORY_FAMILY, context.token)) {
        for (const [queryKey, data] of context.previousDirectory) {
          queryClient.setQueryData(queryKey, data);
        }
      }
      addToast({
        title: 'Failed to update termination details',
        ...(error instanceof Error ? { description: error.message } : {}),
        variant: 'error',
      });
    },
    onSettled: () => {
      void settleOptimistic(queryClient, DIRECTORY_FAMILY, DIRECTORY_RECONCILE);
    },
  });

  // Irreversible and the database may reject it, so this stays server-confirmed.
  const permanentDeleteMutation = useMutation({
    mutationKey: DIRECTORY_FAMILY,
    mutationFn: async (entry: DirectoryEntry) => {
      const response = await fetch(`/api/users/${entry.user_id}/permanent`, {
        method: 'DELETE',
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Failed to delete account' }));
        throw new Error(error.error || 'Failed to delete account');
      }
      return response.json();
    },
    onSuccess: () => {
      closePermanentDeleteDialog();
      addToast({ title: 'Account permanently deleted', variant: 'success' });
    },
    onError: (error) => {
      addToast({
        title: 'Failed to delete account',
        ...(error instanceof Error ? { description: error.message } : {}),
        variant: 'error',
      });
    },
    onSettled: () => {
      void settleOptimistic(queryClient, DIRECTORY_FAMILY, DIRECTORY_RECONCILE);
    },
  });

  const deactivateEmployeeMutation = useMutation({
    mutationKey: DIRECTORY_FAMILY,
    mutationFn: async (entry: DirectoryEntry) => {
      const response = await fetch(`/api/users/${entry.user_id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'inactive' }),
      });

      if (!response.ok) {
        const error = await response
          .json()
          .catch(() => ({ error: 'Failed to deactivate account' }));
        throw new Error(error.error || 'Failed to deactivate account');
      }

      return response.json();
    },
    onMutate: async (entry) => {
      const token = beginOptimistic(queryClient, DIRECTORY_FAMILY);
      await queryClient.cancelQueries({ queryKey: ['directory'] });
      const previousDirectory = queryClient.getQueriesData<DirectoryResponse>({
        queryKey: ['directory'],
      });
      updateDirectoryEntries((current) =>
        current.user_id === entry.user_id ? { ...current, status: 'inactive' } : current
      );
      return { previousDirectory, token };
    },
    onSuccess: () => {
      setDeactivateDialogOpen(false);
      setEmployeeToDeactivate(null);
      addToast({ title: 'Account deactivated', variant: 'success' });
    },
    onError: (_error, _entry, context) => {
      if (context && canRollback(queryClient, DIRECTORY_FAMILY, context.token)) {
        for (const [queryKey, data] of context.previousDirectory) {
          queryClient.setQueryData(queryKey, data);
        }
      }
      addToast({ title: 'Failed to deactivate account', variant: 'error' });
    },
    onSettled: () => {
      void settleOptimistic(queryClient, DIRECTORY_FAMILY, DIRECTORY_RECONCILE);
    },
  });

  const updateEmployeeMutation = useMutation({
    mutationKey: DIRECTORY_FAMILY,
    mutationFn: async ({
      employeeId,
      data,
    }: {
      employeeId: string;
      data: {
        first_name?: string | null;
        last_name?: string | null;
        preferred_name?: string | null;
        departmentId?: string | null;
        divisionId?: string | null;
        position?: string;
        date_hired?: string | null;
        immediate_head?: string | null;
      };
    }) => {
      const response = await fetch(`/api/employees/${employeeId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Failed to update employee' }));
        throw new Error(error.error || 'Failed to update employee');
      }
      return response.json();
    },
    onMutate: async ({ employeeId, data }) => {
      const token = beginOptimistic(queryClient, DIRECTORY_FAMILY);
      await queryClient.cancelQueries({ queryKey: ['directory'] });
      const previousDirectory = queryClient.getQueriesData<DirectoryResponse>({
        queryKey: ['directory'],
      });
      updateDirectoryEntries((current) =>
        current.employee_id !== employeeId
          ? current
          : {
              ...current,
              ...(data.first_name !== undefined ? { first_name: data.first_name } : {}),
              ...(data.last_name !== undefined ? { last_name: data.last_name } : {}),
              ...(data.preferred_name !== undefined
                ? {
                    preferred_name: data.preferred_name,
                    full_name: buildPreferredDisplayName(
                      data.preferred_name,
                      data.first_name ?? current.first_name,
                      data.last_name ?? current.last_name
                    ),
                  }
                : {}),
              ...(data.position !== undefined ? { position: data.position } : {}),
              ...(data.date_hired !== undefined ? { start_date: data.date_hired } : {}),
            }
      );
      return { previousDirectory, token };
    },
    onSuccess: () => {
      setEditDialogOpen(false);
      setEmployeeToEdit(null);
      addToast({ title: 'Employee updated', variant: 'success' });
    },
    onError: (error, _variables, context) => {
      if (context && canRollback(queryClient, DIRECTORY_FAMILY, context.token)) {
        for (const [queryKey, data] of context.previousDirectory) {
          queryClient.setQueryData(queryKey, data);
        }
      }
      addToast({
        title: 'Failed to update employee',
        ...(error instanceof Error ? { description: error.message } : {}),
        variant: 'error',
      });
    },
    onSettled: () => {
      void settleOptimistic(queryClient, DIRECTORY_FAMILY, DIRECTORY_RECONCILE);
    },
  });

  const handleTerminateClick = (entry: DirectoryEntry) => {
    setEmployeeToTerminate(entry);
    setTerminateReason('');
    setTerminateDialogOpen(true);
  };

  const handleRestoreClick = (entry: DirectoryEntry) => {
    setEmployeeToRestore(entry);
    setRestoreDialogOpen(true);
  };

  const handleEditTerminationClick = (entry: DirectoryEntry) => {
    setEmployeeToEditTermination(entry);
    setEditTerminationDate(entry.date_terminated?.slice(0, 10) ?? '');
    setEditTerminationReason(entry.termination_reason ?? '');
    setTerminationDateDialogOpen(true);
  };

  const closeTerminationDateDialog = () => {
    setTerminationDateDialogOpen(false);
    setEmployeeToEditTermination(null);
    setEditTerminationDate('');
    setEditTerminationReason('');
  };

  const terminationDateChanged =
    editTerminationDate !== (employeeToEditTermination?.date_terminated?.slice(0, 10) ?? '');
  const terminationReasonChanged =
    editTerminationReason.trim() !== (employeeToEditTermination?.termination_reason ?? '').trim();

  const handleTerminationDetailsSubmit = () => {
    if (!employeeToEditTermination || !editTerminationDate) return;
    if (!terminationDateChanged && !terminationReasonChanged) {
      closeTerminationDateDialog();
      return;
    }
    updateTerminationDetailsMutation.mutate({
      entry: employeeToEditTermination,
      ...(terminationDateChanged ? { date: editTerminationDate } : {}),
      ...(terminationReasonChanged ? { reason: editTerminationReason.trim() || null } : {}),
    });
  };

  const handlePermanentDeleteClick = (entry: DirectoryEntry) => {
    setEmployeeToDelete(entry);
    setDeleteConfirmText('');
    setPermanentDeleteDialogOpen(true);
  };

  const closePermanentDeleteDialog = () => {
    setPermanentDeleteDialogOpen(false);
    setEmployeeToDelete(null);
    setDeleteConfirmText('');
  };

  const handleDeactivateClick = (entry: DirectoryEntry) => {
    setEmployeeToDeactivate(entry);
    setDeactivateDialogOpen(true);
  };

  const handleEditClick = (entry: DirectoryEntry) => {
    setEmployeeToEdit(entry);
    setEditFirstName(entry.first_name || '');
    setEditLastName(entry.last_name || '');
    setEditPreferredName(entry.preferred_name || '');
    // department_id/division_id are null for people placed only through the legacy text columns;
    // match the directory's names so the dialog opens on their current placement.
    const matchByName = (
      options: ReadonlyArray<{ id: string; name: string }>,
      name: string | null
    ): string =>
      options.find(
        (option) => option.name.trim().toLowerCase() === (name ?? '').trim().toLowerCase()
      )?.id ?? '';
    setEditDepartment(
      entry.department_id || matchByName(departmentsData?.data ?? [], entry.department_name)
    );
    setEditDivision(
      entry.division_id || matchByName(divisionsData?.data ?? [], entry.division_name)
    );
    setEditPosition(entry.position || '');
    setEditStartDate(entry.start_date || '');
    setEditManagerId(null);
    setEditManagerTouched(false);
    setShowCreateDepartmentForm(false);
    setNewDepartmentName('');
    setCreateDepartmentError('');
    setShowCreateDivisionForm(false);
    setNewDivisionName('');
    setCreateDivisionError('');
    setEditDialogOpen(true);
  };

  const closeEditDialog = () => {
    setEditDialogOpen(false);
    setEmployeeToEdit(null);
    setEditFirstName('');
    setEditLastName('');
    setEditPreferredName('');
    setEditDepartment('');
    setEditDivision('');
    setEditPosition('');
    setEditStartDate('');
    setShowCreateDepartmentForm(false);
    setNewDepartmentName('');
    setCreateDepartmentError('');
    setShowCreateDivisionForm(false);
    setNewDivisionName('');
    setCreateDivisionError('');
  };

  const handleEditSubmit = () => {
    if (!employeeToEdit?.employee_id) return;

    if (!editFirstName.trim()) {
      addToast({ title: 'First name is required', variant: 'error' });
      return;
    }

    if (!editLastName.trim()) {
      addToast({ title: 'Surname is required', variant: 'error' });
      return;
    }

    if (!editDepartment) {
      addToast({ title: 'Department is required', variant: 'error' });
      return;
    }

    if (!editDivision) {
      addToast({ title: 'Division is required', variant: 'error' });
      return;
    }

    updateEmployeeMutation.mutate({
      employeeId: employeeToEdit.employee_id,
      data: {
        first_name: editFirstName.trim(),
        last_name: editLastName.trim(),
        preferred_name: editPreferredName.trim() || null,
        departmentId: editDepartment,
        divisionId: editDivision,
        position: editPosition,
        date_hired: editStartDate || null,
        ...(editManagerTouched ? { immediate_head: editManagerId } : {}),
      },
    });
  };

  const handleCreateDepartment = async (): Promise<void> => {
    const departmentName = newDepartmentName.trim();

    if (!departmentName) {
      setCreateDepartmentError('Department name is required.');
      return;
    }

    setCreateDepartmentError('');

    try {
      const result = await createDepartmentMutation.mutateAsync({ name: departmentName });
      await refetchDepartments();
      setEditDepartment(result.data.id);
      setNewDepartmentName('');
      setShowCreateDepartmentForm(false);
      addToast({ title: 'Department created', variant: 'success' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create department';
      setCreateDepartmentError(message);
      addToast({ title: message, variant: 'error' });
    }
  };

  const handleCreateDivision = async (): Promise<void> => {
    const divisionName = newDivisionName.trim();

    if (!divisionName) {
      setCreateDivisionError('Division name is required.');
      return;
    }

    setCreateDivisionError('');

    try {
      const result = await createDivisionMutation.mutateAsync({ name: divisionName });
      await refetchDivisions();
      setEditDivision(result.data.id);
      setNewDivisionName('');
      setShowCreateDivisionForm(false);
      addToast({ title: 'Division created', variant: 'success' });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create division';
      setCreateDivisionError(message);
      addToast({ title: message, variant: 'error' });
    }
  };

  const filters: DirectoryFilters = {
    sortBy,
    sortOrder,
    page,
    pageSize,
    ...(activeTab === 'former'
      ? { status: 'terminated' }
      : {
          excludeTerminated: true,
          ...(search && { search }),
          ...(roleFilters.length > 0 && { roles: roleFilters }),
          ...(departmentFilters.length > 0 && { departments: departmentFilters }),
          ...(divisionFilters.length > 0 && { divisions: divisionFilters }),
          ...(statusFilter && { status: statusFilter }),
          ...(employmentTypeFilter && { employmentType: employmentTypeFilter }),
        }),
    ...(activeTab === 'former' && search && { search }),
  };

  const { data, isLoading, isError } = useDirectory(filters);
  const { exportCsv, exportExcel } = useDirectoryExport(filters);

  const [exporting, setExporting] = useState(false);

  const handleExport = async () => {
    setExporting(true);
    try {
      await exportCsv();
      addToast({ title: 'Export complete', variant: 'success' });
    } catch (error) {
      addToast({
        title: 'Failed to export CSV',
        description: getErrorMessage(error, 'Please try again.'),
        variant: 'error',
      });
    } finally {
      setExporting(false);
    }
  };

  const handleExportExcel = async () => {
    setExporting(true);
    try {
      await exportExcel();
      addToast({ title: 'Export complete', variant: 'success' });
    } catch (error) {
      addToast({
        title: 'Failed to export Excel',
        description: getErrorMessage(error, 'Please try again.'),
        variant: 'error',
      });
    } finally {
      setExporting(false);
    }
  };

  const handleSort = (column: string) => {
    if (sortBy === column) {
      setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(column);
      setSortOrder('asc');
    }
    setPage(1);
  };

  const entries = data?.data || [];
  const metadata = data?.metadata;
  const pagination = data?.pagination;
  const departmentOptions = (departmentsData?.data ?? []).map((department) => ({
    value: department.name,
    label: department.name,
  }));
  const divisionOptions = (divisionsData?.data ?? []).map((division) => ({
    value: division.name,
    label: division.name,
  }));
  const roleOptions = (metadata?.availableRoles || []).map((role) => ({
    value: role,
    label: role.replace(/_/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase()),
  }));
  const editableDepartments = departmentsData?.data ?? [];
  const editableDivisions = divisionsData?.data ?? [];

  return (
    <div className="flex flex-col gap-6 p-3">
      {/* Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <PageTitle>
            Company Directory
          </PageTitle>
          <p className="mt-1 text-sm text-muted-foreground">
            Master directory of all employees and associates
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isSuperAdmin && (
            <>
              <Button variant="outline" onClick={() => setManageDepartmentLeadsOpen(true)}>
                <Users className="mr-2 h-4 w-4" strokeWidth={1.5} />
                Manage departments
              </Button>
              <Button onClick={() => setInviteLeadershipOpen(true)}>
                <UserPlus className="h-4 w-4 mr-2" strokeWidth={1.5} />
                Invite Leadership
              </Button>
            </>
          )}
          <Button variant="outline" onClick={handleExport} disabled={exporting}>
            <Download className="h-4 w-4 mr-2" strokeWidth={1.5} />
            {exporting ? 'Exporting...' : 'Export CSV'}
          </Button>
          <Button variant="outline" onClick={handleExportExcel} disabled={exporting}>
            <Download className="h-4 w-4 mr-2" strokeWidth={1.5} />
            {exporting ? 'Exporting...' : 'Export Excel'}
          </Button>
        </div>
      </div>

      {/* Summary Stats */}
      {metadata && (
        <StatCardGrid columns={6}>
          <StatCard
            label="Total"
            value={metadata.total}
            icon={<Users className="h-4 w-4" strokeWidth={1.5} />}
          />
          <StatCard
            label="Active"
            value={metadata.active}
            icon={<UserCheck className="h-4 w-4" strokeWidth={1.5} />}
          />
          <StatCard
            label="Associates"
            value={metadata.interns}
            icon={<BookOpen className="h-4 w-4" strokeWidth={1.5} />}
          />
          <StatCard
            label="On Leave"
            value={metadata.onLeave}
            icon={<Clock className="h-4 w-4" strokeWidth={1.5} />}
          />
          <StatCard
            label="Probation"
            value={metadata.probation}
            icon={<AlertCircle className="h-4 w-4" strokeWidth={1.5} />}
          />
          <StatCard
            label="Former"
            value={metadata.terminated}
            icon={<UserMinus className="h-4 w-4" strokeWidth={1.5} />}
          />
        </StatCardGrid>
      )}

      {/* Tabs */}
      <Tabs
        value={activeTab}
        onValueChange={(v) => {
          setActiveTab(v as 'active' | 'former');
          setPage(1);
        }}
      >
        <TabsList>
          <TabsTrigger value="active">Active</TabsTrigger>
          <TabsTrigger value="former">Former</TabsTrigger>
        </TabsList>
      </Tabs>
      {/* Filters — only shown on active tab */}
      {activeTab === 'active' && (
        <div className="flex flex-wrap items-center gap-3">
          <FilterSearchInput
            placeholder="Search by name, email, or position…"
            value={search}
            onChange={(value) => {
              setSearch(value);
              setPage(1);
            }}
            className="sm:w-auto sm:flex-1 min-w-[200px]"
          />
          <MultiSelectFilter
            label="Roles"
            options={roleOptions}
            selected={roleFilters}
            onSelectionChange={(selected) => {
              setRoleFilters(selected);
              setPage(1);
            }}
          />
          <MultiSelectFilter
            label="Departments"
            options={departmentOptions}
            selected={departmentFilters}
            onSelectionChange={(selected) => {
              setDepartmentFilters(selected);
              setPage(1);
            }}
          />
          <MultiSelectFilter
            label="Divisions"
            options={divisionOptions}
            selected={divisionFilters}
            onSelectionChange={(selected) => {
              setDivisionFilters(selected);
              setPage(1);
            }}
          />
          <FilterSelect
            label="Status"
            value={statusFilter || FILTER_ALL_VALUE}
            onValueChange={(v) => {
              setStatusFilter(v === FILTER_ALL_VALUE ? '' : v);
              setPage(1);
            }}
            options={DIRECTORY_STATUS_OPTIONS}
          />
          <FilterSelect
            label="Employment Type"
            value={employmentTypeFilter || FILTER_ALL_VALUE}
            onValueChange={(v) => {
              setEmploymentTypeFilter(v === FILTER_ALL_VALUE ? '' : v);
              setPage(1);
            }}
            options={DIRECTORY_EMPLOYMENT_TYPE_OPTIONS}
          />
        </div>
      )}

      {/* Table */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="text-base">
              {activeTab === 'former' ? 'Former Employees' : 'Directory'}
              {pagination && (
                <span className="text-sm font-normal text-zinc-500 dark:text-zinc-400 ml-2">
                  ({pagination.total} total)
                </span>
              )}
            </CardTitle>
            {/* Pagination - Gmail style at top */}
            {pagination && pagination.totalPages > 1 && (
              <PaginationBar
                page={page}
                totalPages={pagination.totalPages}
                onPageChange={setPage}
                total={pagination.total}
                pageSize={pageSize}
              />
            )}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          {isLoading ? (
            <EmptyState
              icon={
                <div className="h-5 w-5 animate-spin rounded-full border-2 border-slate-600 border-t-transparent" />
              }
              title="Loading directory"
              description="Fetching employee records and current filter results."
              size="sm"
            />
          ) : isError ? (
            <EmptyState
              icon={AlertCircle}
              title="Failed to load directory"
              description="There was a problem fetching the employee directory. Please try again."
              size="sm"
            />
          ) : entries.length === 0 ? (
            <EmptyState
              icon={activeTab === 'former' ? UserMinus : Users}
              title={activeTab === 'former' ? 'No former employees' : 'No employees found'}
              description={
                activeTab === 'former'
                  ? 'No terminated employees on record. Terminated employees will appear here.'
                  : 'No employees matched your current directory filters.'
              }
              size="sm"
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <SortableTableHead
                      column="full_name"
                      sortColumn={sortBy}
                      sortDirection={sortOrder}
                      onSort={handleSort}
                      className="w-[250px]"
                    >
                      Employee
                    </SortableTableHead>
                    <TableHead>Role</TableHead>
                    <SortableTableHead
                      column="department_name"
                      sortColumn={sortBy}
                      sortDirection={sortOrder}
                      onSort={handleSort}
                    >
                      Department
                    </SortableTableHead>
                    <SortableTableHead
                      column="division_name"
                      sortColumn={sortBy}
                      sortDirection={sortOrder}
                      onSort={handleSort}
                    >
                      Division
                    </SortableTableHead>
                    <TableHead>Position</TableHead>
                    {activeTab === 'former' ? (
                      <>
                        <SortableTableHead
                          column="start_date"
                          sortColumn={sortBy}
                          sortDirection={sortOrder}
                          onSort={handleSort}
                        >
                          Start Date
                        </SortableTableHead>
                        <TableHead>Terminated</TableHead>
                        <TableHead>Reason</TableHead>
                      </>
                    ) : (
                      <>
                        <SortableTableHead
                          column="status"
                          sortColumn={sortBy}
                          sortDirection={sortOrder}
                          onSort={handleSort}
                        >
                          Status
                        </SortableTableHead>
                        <SortableTableHead
                          column="start_date"
                          sortColumn={sortBy}
                          sortDirection={sortOrder}
                          onSort={handleSort}
                        >
                          Start Date
                        </SortableTableHead>
                        <TableHead>Contact</TableHead>
                      </>
                    )}
                    <TableHead className="w-[100px] text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {entries.map((entry) => (
                    <TableRow
                      key={entry.user_id}
                      className="cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                      onDoubleClick={() => router.push(`/admin/directory/${entry.user_id}`)}
                    >
                      <TableCell>
                        <div className="flex items-center gap-3">
                          <Avatar className="h-8 w-8">
                            <AvatarImage src={entry.avatar_url || undefined} />
                            <AvatarFallback className="text-xs bg-slate-100 dark:bg-zinc-900/30 text-slate-700 dark:text-zinc-400">
                              {getInitials(entry.full_name || 'U')}
                            </AvatarFallback>
                          </Avatar>
                          <div>
                            <div className="flex items-center gap-1.5">
                              <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                                {entry.full_name || 'Unknown'}
                              </p>
                              {(entry.pending_changes_count ?? 0) > 0 && (
                                <CountBadge
                                  className="gap-0.5"
                                  variant="accent"
                                  size="sm"
                                  title={`${entry.pending_changes_count} pending change request(s)`}
                                >
                                  <AlertCircle className="h-2.5 w-2.5" strokeWidth={2} />
                                  {entry.pending_changes_count}
                                </CountBadge>
                              )}
                            </div>
                            <p className="text-xs text-zinc-500 dark:text-zinc-400">
                              {entry.email || '—'}
                            </p>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="text-xs capitalize">
                          {entry.role?.replace('_', ' ') || '—'}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-sm text-zinc-600 dark:text-zinc-300">
                        {entry.department_name || '—'}
                      </TableCell>
                      <TableCell className="text-sm text-zinc-600 dark:text-zinc-300">
                        {entry.division_name || '—'}
                      </TableCell>
                      <TableCell className="text-sm text-zinc-600 dark:text-zinc-300">
                        {entry.position || '—'}
                      </TableCell>
                      {activeTab === 'former' ? (
                        <>
                          <TableCell className="text-sm text-zinc-600 dark:text-zinc-300 tabular-nums">
                            {formatDate(entry.start_date)}
                          </TableCell>
                          <TableCell className="text-sm text-zinc-600 dark:text-zinc-300 tabular-nums">
                            {formatDate(entry.date_terminated)}
                          </TableCell>
                          <TableCell className="max-w-[220px] text-sm text-zinc-600 dark:text-zinc-300">
                            {entry.termination_reason ? (
                              <span className="block truncate" title={entry.termination_reason}>
                                {entry.termination_reason}
                              </span>
                            ) : (
                              <span className="text-zinc-400 dark:text-zinc-500">—</span>
                            )}
                          </TableCell>
                        </>
                      ) : (
                        <>
                          <TableCell>
                            <Badge
                              variant={getStatusBadgeVariant(entry.status)}
                              className="text-xs capitalize"
                            >
                              {entry.status?.replace('_', ' ') || '—'}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-sm text-zinc-600 dark:text-zinc-300 tabular-nums">
                            {formatDate(entry.start_date)}
                          </TableCell>
                          <TableCell className="text-sm text-zinc-600 dark:text-zinc-300">
                            {entry.contact_number || '—'}
                          </TableCell>
                        </>
                      )}
                      <TableCell className="text-right">
                        <div
                          className="flex items-center justify-end"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <RowActionsTrigger label="Actions" />
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem
                                onClick={() => router.push(`/admin/directory/${entry.user_id}`)}
                              >
                                <Eye className="mr-2 h-3.5 w-3.5" strokeWidth={1.5} />
                                View Details
                              </DropdownMenuItem>
                              {entry.employee_id && (
                                <DropdownMenuItem
                                  onClick={() =>
                                    router.push(`/admin/performance/employee/${entry.employee_id}`)
                                  }
                                >
                                  <Target className="mr-2 h-3.5 w-3.5" strokeWidth={1.5} />
                                  View Performance
                                </DropdownMenuItem>
                              )}
                              {activeTab === 'former' ? (
                                isAdminOrSuperAdmin && (
                                  <>
                                    <DropdownMenuSeparator />
                                    {entry.employee_id && (
                                      <DropdownMenuItem
                                        onClick={() => handleEditTerminationClick(entry)}
                                      >
                                        <CalendarClock
                                          className="mr-2 h-3.5 w-3.5"
                                          strokeWidth={1.5}
                                        />
                                        Edit Termination Details
                                      </DropdownMenuItem>
                                    )}
                                    <DropdownMenuItem onClick={() => handleRestoreClick(entry)}>
                                      <RotateCcw className="mr-2 h-3.5 w-3.5" strokeWidth={1.5} />
                                      Restore to Active
                                    </DropdownMenuItem>
                                    {isManageableDirectoryEntry(entry) &&
                                      (isSuperAdmin ||
                                        (entry.role !== 'admin' &&
                                          entry.role !== 'super_admin')) && (
                                        <>
                                          <DropdownMenuSeparator />
                                          <DropdownMenuItem
                                            className="text-red-600 focus:text-red-600 dark:text-red-400 dark:focus:text-red-400"
                                            onClick={() => handlePermanentDeleteClick(entry)}
                                          >
                                            <Trash2
                                              className="mr-2 h-3.5 w-3.5"
                                              strokeWidth={1.5}
                                            />
                                            Delete Permanently
                                          </DropdownMenuItem>
                                        </>
                                      )}
                                  </>
                                )
                              ) : (
                                <>
                                  {isAdminOrSuperAdmin && entry.employee_id && (
                                    <>
                                      <DropdownMenuSeparator />
                                      <DropdownMenuItem onClick={() => handleEditClick(entry)}>
                                        <Pencil className="mr-2 h-3.5 w-3.5" strokeWidth={1.5} />
                                        Edit Employee Details
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                  {isAdminOrSuperAdmin &&
                                    isManageableDirectoryEntry(entry) &&
                                    entry.status !== 'inactive' && (
                                      <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem
                                          onClick={() => handleDeactivateClick(entry)}
                                        >
                                          <UserX className="mr-2 h-3.5 w-3.5" strokeWidth={1.5} />
                                          Deactivate
                                        </DropdownMenuItem>
                                      </>
                                    )}
                                  {isAdminOrSuperAdmin && isManageableDirectoryEntry(entry) && (
                                    <>
                                      <DropdownMenuSeparator />
                                      <DropdownMenuItem
                                        className="text-amber-600 focus:text-amber-600 dark:text-amber-400 dark:focus:text-amber-400"
                                        onClick={() => handleTerminateClick(entry)}
                                      >
                                        <UserMinus className="mr-2 h-3.5 w-3.5" strokeWidth={1.5} />
                                        Terminate
                                      </DropdownMenuItem>
                                    </>
                                  )}
                                </>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
      {/* Terminate Confirmation Dialog */}
      <Dialog open={terminateDialogOpen} onOpenChange={setTerminateDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-amber-600 dark:text-amber-400">
              <UserMinus className="h-5 w-5" />
              Terminate Directory Account
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to terminate{' '}
              <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                {employeeToTerminate?.full_name}
              </span>
              ? Their record will be preserved in the <strong>Former Employees</strong> tab with a
              termination date. This can be reversed using the Restore action.
            </DialogDescription>
          </DialogHeader>
          <TerminationReasonField
            id="terminate-reason"
            label="Reason (optional)"
            value={terminateReason}
            onChange={setTerminateReason}
            disabled={terminateEmployeeMutation.isPending}
          />
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setTerminateDialogOpen(false);
                setEmployeeToTerminate(null);
                setTerminateReason('');
              }}
              disabled={terminateEmployeeMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (employeeToTerminate) {
                  terminateEmployeeMutation.mutate({
                    entry: employeeToTerminate,
                    reason: terminateReason,
                  });
                }
              }}
              disabled={terminateEmployeeMutation.isPending}
            >
              {terminateEmployeeMutation.isPending ? 'Terminating...' : 'Terminate'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Termination Details Dialog */}
      <Dialog
        open={terminationDateDialogOpen}
        onOpenChange={(open) => {
          if (!open) closeTerminationDateDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarClock className="h-5 w-5" />
              Edit Termination Details
            </DialogTitle>
            <DialogDescription>
              Termination date and reason for{' '}
              <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                {employeeToEditTermination?.full_name}
              </span>
              . Only admins and super admins can see this.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="edit-termination-date">Termination Date</Label>
              <Input
                id="edit-termination-date"
                type="date"
                value={editTerminationDate}
                min={employeeToEditTermination?.start_date?.slice(0, 10)}
                max={new Date().toISOString().slice(0, 10)}
                onChange={(event) => setEditTerminationDate(event.target.value)}
              />
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Must be on or after the start date and not in the future.
              </p>
            </div>
            <TerminationReasonField
              id="edit-termination-reason"
              value={editTerminationReason}
              onChange={setEditTerminationReason}
              disabled={updateTerminationDetailsMutation.isPending}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={closeTerminationDateDialog}
              disabled={updateTerminationDetailsMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={handleTerminationDetailsSubmit}
              disabled={
                !editTerminationDate ||
                (!terminationDateChanged && !terminationReasonChanged) ||
                updateTerminationDetailsMutation.isPending
              }
            >
              {updateTerminationDetailsMutation.isPending ? 'Saving...' : 'Save'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Permanent Delete Confirmation Dialog */}
      <Dialog
        open={permanentDeleteDialogOpen}
        onOpenChange={(open) => {
          if (!open && !permanentDeleteMutation.isPending) closePermanentDeleteDialog();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-red-600 dark:text-red-400">
              <Trash2 className="h-5 w-5" />
              Delete Permanently
            </DialogTitle>
            <DialogDescription>
              This permanently deletes{' '}
              <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                {employeeToDelete?.full_name || employeeToDelete?.email}
              </span>
              &apos;s login and personal data (contact, bank and payroll details, documents,
              self-evaluations, access). Shared work such as tasks, tickets, reports, invoices and
              payments stays, still showing their name. <strong>This cannot be undone</strong> and
              they cannot be restored afterwards.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="confirm-permanent-delete">
              Type <span className="font-mono font-semibold">DELETE</span> to confirm
            </Label>
            <Input
              id="confirm-permanent-delete"
              maxLength={120}
              value={deleteConfirmText}
              autoComplete="off"
              onChange={(event) => setDeleteConfirmText(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={closePermanentDeleteDialog}
              disabled={permanentDeleteMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                if (employeeToDelete) {
                  permanentDeleteMutation.mutate(employeeToDelete);
                }
              }}
              disabled={deleteConfirmText !== 'DELETE' || permanentDeleteMutation.isPending}
            >
              {permanentDeleteMutation.isPending ? 'Deleting...' : 'Delete Permanently'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Restore Confirmation Dialog */}
      <Dialog open={restoreDialogOpen} onOpenChange={setRestoreDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5" />
              Restore Employee / Associate
            </DialogTitle>
            <DialogDescription>
              This will restore{' '}
              <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                {employeeToRestore?.full_name}
              </span>{' '}
              to <strong>active</strong> status and clear their termination date. They will reappear
              in the Active Employees tab.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setRestoreDialogOpen(false);
                setEmployeeToRestore(null);
              }}
              disabled={restoreEmployeeMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (employeeToRestore) {
                  restoreEmployeeMutation.mutate(employeeToRestore);
                }
              }}
              disabled={restoreEmployeeMutation.isPending}
            >
              {restoreEmployeeMutation.isPending ? 'Restoring...' : 'Restore'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deactivateDialogOpen} onOpenChange={setDeactivateDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserX className="h-5 w-5" />
              Deactivate Directory Account
            </DialogTitle>
            <DialogDescription>
              This will set{' '}
              <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                {employeeToDeactivate?.full_name}
              </span>{' '}
              to inactive without removing their directory record.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setDeactivateDialogOpen(false);
                setEmployeeToDeactivate(null);
              }}
              disabled={deactivateEmployeeMutation.isPending}
            >
              Cancel
            </Button>
            <Button
              onClick={() => {
                if (employeeToDeactivate) {
                  deactivateEmployeeMutation.mutate(employeeToDeactivate);
                }
              }}
              disabled={deactivateEmployeeMutation.isPending}
            >
              {deactivateEmployeeMutation.isPending ? 'Deactivating...' : 'Deactivate'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <InviteUserModal
        open={inviteLeadershipOpen}
        onOpenChange={setInviteLeadershipOpen}
        allowedRoles={['admin', 'super_admin']}
      />
      <ManageDepartmentLeadsDialog
        open={manageDepartmentLeadsOpen}
        onOpenChange={setManageDepartmentLeadsOpen}
        departments={editableDepartments}
      />

      {/* Edit Employee Dialog */}
      <Dialog
        open={editDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            closeEditDialog();
          }
        }}
      >
        <DialogContent className="max-h-[calc(100vh-2rem)] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Pencil className="h-5 w-5" />
              Edit Employee
            </DialogTitle>
            <DialogDescription>
              Update name, department, division, position, manager, and start date for{' '}
              <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                {employeeToEdit?.full_name}
              </span>
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label htmlFor="edit-first-name">First Name</Label>
              <Input
                id="edit-first-name"
                maxLength={120}
                value={editFirstName}
                onChange={(event) => setEditFirstName(event.target.value)}
                placeholder="Enter first name"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-last-name">Surname</Label>
              <Input
                id="edit-last-name"
                maxLength={120}
                value={editLastName}
                onChange={(event) => setEditLastName(event.target.value)}
                placeholder="Enter surname"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-preferred-name">Preferred Name (optional)</Label>
              <Input
                id="edit-preferred-name"
                maxLength={PREFERRED_NAME_MAX_LENGTH}
                value={editPreferredName}
                onChange={(event) => setEditPreferredName(event.target.value)}
                placeholder="e.g. LJ"
              />
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Used instead of the first name in casual references across Control Hub. Payroll,
                invoices, and contracts keep the legal name.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-department">Department</Label>
              <Select value={editDepartment} onValueChange={setEditDepartment}>
                <SelectTrigger
                  id="edit-department"
                  disabled={departmentsLoading && editableDepartments.length === 0}
                >
                  <SelectValue placeholder="Select department" />
                </SelectTrigger>
                <SelectContent>
                  {editableDepartments.map((dept) => (
                    <SelectItem key={dept.id} value={dept.id}>
                      {dept.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="flex items-center justify-between gap-3">
                <div className="text-xs text-zinc-500 dark:text-zinc-400">
                  {departmentsLoading
                    ? 'Loading departments...'
                    : departmentsIsError
                      ? 'Unable to load the saved departments right now.'
                      : 'Departments come from your saved Supabase department list.'}
                </div>
                {isAdminOrSuperAdmin && !showCreateDepartmentForm && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setShowCreateDepartmentForm(true);
                      setCreateDepartmentError('');
                    }}
                  >
                    <Plus className="mr-2 h-4 w-4" strokeWidth={1.5} />
                    Create department
                  </Button>
                )}
              </div>
              {showCreateDepartmentForm && (
                <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-900/40">
                  <div className="space-y-3">
                    <div className="space-y-2">
                      <Label htmlFor="new-department-name">New department name</Label>
                      <Input
                        id="new-department-name"
                        maxLength={150}
                        value={newDepartmentName}
                        onChange={(event) => setNewDepartmentName(event.target.value)}
                        placeholder="Enter department name"
                        disabled={createDepartmentMutation.isPending}
                      />
                    </div>
                    {createDepartmentError && (
                      <p className="text-sm text-rose-600 dark:text-rose-400">
                        {createDepartmentError}
                      </p>
                    )}
                    <div className="flex items-center justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={createDepartmentMutation.isPending}
                        onClick={() => {
                          setShowCreateDepartmentForm(false);
                          setNewDepartmentName('');
                          setCreateDepartmentError('');
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={createDepartmentMutation.isPending}
                        onClick={() => void handleCreateDepartment()}
                      >
                        {createDepartmentMutation.isPending ? 'Creating...' : 'Create'}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-division">Division</Label>
              <Select value={editDivision} onValueChange={setEditDivision}>
                <SelectTrigger
                  id="edit-division"
                  disabled={divisionsLoading && editableDivisions.length === 0}
                >
                  <SelectValue placeholder="Select division" />
                </SelectTrigger>
                <SelectContent>
                  {editableDivisions.map((division) => (
                    <SelectItem key={division.id} value={division.id}>
                      {division.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="flex items-center justify-between gap-3">
                <div className="text-xs text-zinc-500 dark:text-zinc-400">
                  {divisionsLoading
                    ? 'Loading divisions...'
                    : divisionsIsError
                      ? 'Unable to load the saved divisions right now.'
                      : 'Divisions come from your saved Supabase division list.'}
                </div>
                {isAdminOrSuperAdmin && !showCreateDivisionForm && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setShowCreateDivisionForm(true);
                      setCreateDivisionError('');
                    }}
                  >
                    <Plus className="mr-2 h-4 w-4" strokeWidth={1.5} />
                    Create division
                  </Button>
                )}
              </div>
              {showCreateDivisionForm && (
                <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-800 dark:bg-zinc-900/40">
                  <div className="space-y-3">
                    <div className="space-y-2">
                      <Label htmlFor="new-division-name">New division name</Label>
                      <Input
                        id="new-division-name"
                        maxLength={150}
                        value={newDivisionName}
                        onChange={(event) => setNewDivisionName(event.target.value)}
                        placeholder="Enter division name"
                        disabled={createDivisionMutation.isPending}
                      />
                    </div>
                    {createDivisionError && (
                      <p className="text-sm text-rose-600 dark:text-rose-400">
                        {createDivisionError}
                      </p>
                    )}
                    <div className="flex items-center justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={createDivisionMutation.isPending}
                        onClick={() => {
                          setShowCreateDivisionForm(false);
                          setNewDivisionName('');
                          setCreateDivisionError('');
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={createDivisionMutation.isPending}
                        onClick={() => void handleCreateDivision()}
                      >
                        {createDivisionMutation.isPending ? 'Creating...' : 'Create'}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-position">Position</Label>
              <Input
                id="edit-position"
                maxLength={150}
                value={editPosition}
                onChange={(e) => setEditPosition(e.target.value)}
                placeholder="Enter position title"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-manager-search">Manager (immediate head)</Label>
              <PersonSearchSelect
                id="edit-manager-search"
                value={effectiveManagerId}
                onChange={(userId) => {
                  setEditManagerId(userId);
                  setEditManagerTouched(true);
                }}
                excludeUserIds={[employeeToEdit?.user_id]}
                roles={['employee']}
                disabled={editEmployeeQuery.isLoading || updateEmployeeMutation.isPending}
              />
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Shown on probation records and notified about this person&apos;s probation updates.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-start-date">Start Date</Label>
              <Input
                id="edit-start-date"
                type="date"
                value={editStartDate}
                onChange={(event) => setEditStartDate(event.target.value)}
              />
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                This updates the employee&apos;s hire date used for milestone and anniversary
                calculations.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={closeEditDialog}
              disabled={
                updateEmployeeMutation.isPending ||
                createDepartmentMutation.isPending ||
                createDivisionMutation.isPending
              }
            >
              Cancel
            </Button>
            <Button
              onClick={handleEditSubmit}
              disabled={
                updateEmployeeMutation.isPending ||
                createDepartmentMutation.isPending ||
                createDivisionMutation.isPending
              }
            >
              <Save className="mr-2 h-4 w-4" />
              {updateEmployeeMutation.isPending ? 'Saving...' : 'Save Changes'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
