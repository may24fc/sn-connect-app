import { ensureOk } from '@/lib/api-error';
import { beginOptimistic, canRollback, settleOptimistic } from '@/lib/mutation-helpers';
import { type ResourceFilters, queryKeys } from '@/lib/query-keys';
import type { CreateResourceInput, UpdateResourceInput } from '@/lib/schemas/resource.schema';
import { stageFormDataFiles } from '@/lib/storage/stage-form-data';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

/** Mutation family shared by every resource-library mutation (lists, details, bookmarks). */
const RESOURCES_FAMILY = queryKeys.resources.all;

// ============================================
// Types
// ============================================

export interface ResourceRecord {
  id: string;
  title: string;
  description: string | null;
  excerpt: string | null;
  resource_type: 'video' | 'document' | 'image' | 'link' | 'presentation' | 'interactive';
  category:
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
  subcategory: string | null;
  tags: Array<string>;
  file_path: string | null;
  external_url: string | null;
  thumbnail_path: string | null;
  file_size: number | null;
  mime_type: string | null;
  duration_seconds: number | null;
  status: 'draft' | 'published' | 'archived';
  published_at: string | null;
  expires_at: string | null;
  is_public: boolean;
  target_roles: Array<string>;
  target_departments: Array<string>;
  target_employees: Array<string>;
  is_featured: boolean;
  is_pinned: boolean;
  display_order: number;
  view_count: number;
  download_count: number;
  bookmark_count: number;
  version: number;
  previous_version_id: string | null;
  access_level?: 'full' | 'view_only';
  author_id: string;
  created_at: string;
  updated_at: string;
  created_by: string | null;
  deleted_at: string | null;
}

interface ResourceListResponse {
  data: Array<ResourceRecord>;
  pagination: {
    page: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  /** Whole-dataset status counts. Admin responses only. */
  stats?: ResourceListStats;
}

export interface ResourceListStats {
  total: number;
  published: number;
  draft: number;
  archived: number;
}

// ============================================
// Query Hooks
// ============================================

export function useResources(filters: ResourceFilters = {}) {
  return useQuery({
    queryKey: queryKeys.resources.list(filters),
    queryFn: async (): Promise<ResourceListResponse> => {
      const params = new URLSearchParams();
      if (filters.search) params.append('search', filters.search);
      if (filters.status) params.append('status', filters.status);
      if (filters.category) params.append('category', filters.category);
      if (filters.resourceType) params.append('resourceType', filters.resourceType);
      if (filters.tags) params.append('tags', filters.tags.join(','));
      if (filters.authorId) params.append('authorId', filters.authorId);
      if (filters.isFeatured !== undefined) params.append('isFeatured', String(filters.isFeatured));
      if (filters.isPinned !== undefined) params.append('isPinned', String(filters.isPinned));
      if (filters.startDate) params.append('startDate', filters.startDate);
      if (filters.endDate) params.append('endDate', filters.endDate);
          if ((filters as any).folderId) params.append('folderId', (filters as any).folderId);
      if (filters.page) params.append('page', String(filters.page));
      if (filters.pageSize) params.append('pageSize', String(filters.pageSize));
      if (filters.sortBy) params.append('sortBy', filters.sortBy);
      if (filters.sortOrder) params.append('sortOrder', filters.sortOrder);

      const response = await fetch(`/api/resources?${params.toString()}`);
      await ensureOk(response, 'Failed to fetch resources');
      return response.json();
    },
  });
}

export function useResource(id: string) {
  return useQuery({
    queryKey: queryKeys.resources.detail(id),
    queryFn: async (): Promise<{ data: ResourceRecord }> => {
      const response = await fetch(`/api/resources/${id}`);
      await ensureOk(response, 'Failed to fetch resource');
      return response.json();
    },
    enabled: !!id,
  });
}

export function useResourceAnalytics(id: string) {
  return useQuery({
    queryKey: queryKeys.resources.analytics(id),
    queryFn: async () => {
      const response = await fetch(`/api/resources/${id}/analytics`);
      if (!response.ok) throw new Error('Failed to fetch resource analytics');
      return response.json();
    },
    enabled: !!id,
  });
}

// ============================================
// Mutation Hooks
// ============================================

export function useCreateResource() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async (payload: CreateResourceInput): Promise<{ data: ResourceRecord }> => {
      const response = await fetch('/api/resources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to create resource');
      }

      return response.json();
    },
    onSettled: () => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [queryKeys.resources.all]);
    },
  });
}

export function useUpdateResource(id: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async (payload: UpdateResourceInput): Promise<{ data: ResourceRecord }> => {
      const response = await fetch(`/api/resources/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to update resource');
      }

      return response.json();
    },
    onSettled: () => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [
        queryKeys.resources.all,
        queryKeys.resources.detail(id),
      ]);
    },
  });
}

export function useDeleteResource() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async (id: string): Promise<{ success: boolean }> => {
      const response = await fetch(`/api/resources/${id}`, { method: 'DELETE' });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to delete resource');
      }
      return response.json();
    },
    onSettled: () => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [queryKeys.resources.all]);
    },
  });
}

export function usePublishResource() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async (id: string): Promise<{ data: ResourceRecord }> => {
      const response = await fetch(`/api/resources/${id}/publish`, { method: 'POST' });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to publish resource');
      }
      return response.json();
    },
    onSettled: (_data, _error, id) => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [
        queryKeys.resources.all,
        queryKeys.resources.detail(id),
      ]);
    },
  });
}

export function useArchiveResource() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async (id: string): Promise<{ data: ResourceRecord }> => {
      const response = await fetch(`/api/resources/${id}/archive`, { method: 'POST' });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to archive resource');
      }
      return response.json();
    },
    onSettled: (_data, _error, id) => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [
        queryKeys.resources.all,
        queryKeys.resources.detail(id),
      ]);
    },
  });
}

export function useRestoreResource() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async (id: string): Promise<{ data: ResourceRecord }> => {
      const response = await fetch(`/api/resources/${id}/restore`, { method: 'POST' });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to restore resource');
      }
      return response.json();
    },
    onSettled: (_data, _error, id) => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [
        queryKeys.resources.all,
        queryKeys.resources.detail(id),
      ]);
    },
  });
}

export function useToggleResourceFeatured() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async ({
      id,
      featured,
    }: { id: string; featured: boolean }): Promise<{ data: ResourceRecord }> => {
      const response = await fetch(`/api/resources/${id}/featured`, {
        method: featured ? 'POST' : 'DELETE',
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to update featured status');
      }
      return response.json();
    },
    // Optimistic update for instant UI feedback
    onMutate: async ({ id, featured }) => {
      const token = beginOptimistic(queryClient, RESOURCES_FAMILY);
      // Cancel outgoing refetches
      await queryClient.cancelQueries({ queryKey: queryKeys.resources.all });
      await queryClient.cancelQueries({ queryKey: queryKeys.resources.detail(id) });

      // Snapshot previous values
      const previousResourceLists = queryClient.getQueriesData({
        queryKey: queryKeys.resources.all,
      });
      const previousResource = queryClient.getQueryData(queryKeys.resources.detail(id));

      // Optimistically update detail view
      queryClient.setQueryData(queryKeys.resources.detail(id), (old: any) => {
        if (!old?.data) return old;
        return {
          ...old,
          data: { ...old.data, is_featured: featured },
        };
      });

      // Optimistically update list views
      queryClient.setQueriesData({ queryKey: queryKeys.resources.all }, (old: any) => {
        if (!old?.data) return old;
        return {
          ...old,
          data: old.data.map((resource: ResourceRecord) =>
            resource.id === id ? { ...resource, is_featured: featured } : resource
          ),
        };
      });

      return { previousResourceLists, previousResource, token };
    },
    onError: (_err, { id }, context) => {
      // Rollback on error, unless a later resource mutation has started since
      if (!context || !canRollback(queryClient, RESOURCES_FAMILY, context.token)) return;
      for (const [key, data] of context.previousResourceLists) {
        queryClient.setQueryData(key, data);
      }
      if (context.previousResource) {
        queryClient.setQueryData(queryKeys.resources.detail(id), context.previousResource);
      }
    },
    onSettled: (_, __, { id }) => {
      // Refetch once no resource mutation is pending
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [
        queryKeys.resources.all,
        queryKeys.resources.detail(id),
        queryKeys.resources.featured(),
      ]);
    },
  });
}

export function useUploadResource() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async (
      formData: FormData
    ): Promise<{
      data: { filePath: string; fileName: string; fileSize: number; mimeType: string };
    }> => {
      const response = await fetch('/api/resources/upload', {
        method: 'POST',
        body: await stageFormDataFiles(formData),
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to upload resource');
      }

      return response.json();
    },
    onSettled: () => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [queryKeys.resources.all]);
    },
  });
}

// ============================================
// Pending / Admin Hooks
// ============================================

export function usePendingResources() {
  return useQuery({
    queryKey: ['resources', 'pending'],
    queryFn: async () => {
      const response = await fetch('/api/resources/pending');
      if (!response.ok) throw new Error('Failed to fetch pending resources');
      return response.json();
    },
  });
}

export function useApproveResource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/resources/${id}/approve`, { method: 'POST' });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to approve resource');
      }
      return response.json();
    },
    onSettled: (_data, _error, id) => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [
        queryKeys.resources.all,
        queryKeys.resources.detail(id),
        queryKeys.resources.pending(),
      ]);
    },
  });
}

export function useRejectResource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async ({ id, notes }: { id: string; notes?: string }) => {
      const response = await fetch(`/api/resources/${id}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to reject resource');
      }
      return response.json();
    },
    onSettled: (_data, _error, { id }) => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [
        queryKeys.resources.all,
        queryKeys.resources.detail(id),
        queryKeys.resources.pending(),
      ]);
    },
  });
}

// ============================================
// Folder Hooks
// ============================================

export function useResourceFolders() {
  return useQuery({
    queryKey: ['resource_folders'],
    queryFn: async () => {
      const response = await fetch('/api/resources/folders');
      if (!response.ok) throw new Error('Failed to fetch resource folders');
      return response.json();
    },
  });
}

export function useCreateResourceFolder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: { name: string; description?: string; color?: string; icon?: string }) => {
      const response = await fetch('/api/resources/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to create folder');
      }
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['resource_folders'] });
    },
  });
}

export function useUpdateResourceFolder(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (payload: Record<string, any>) => {
      const response = await fetch(`/api/resources/folders/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to update folder');
      }
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['resource_folders'] });
    },
  });
}

export function useDeleteResourceFolder() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/resources/folders/${id}`, { method: 'DELETE' });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.error || 'Failed to delete folder');
      }
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['resource_folders'] });
    },
  });
}

export interface BulkUploadResult {
  fileName: string;
  success: boolean;
  error?: string;
  resourceId?: string;
}

export interface BulkUploadResponse {
  data: {
    results: Array<BulkUploadResult>;
    summary: { total: number; success: number; failed: number };
  };
}

/** Uploads multiple files to /api/resources/bulk-upload, creating one draft resource per file. */
export function useBulkUploadResources() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: RESOURCES_FAMILY,
    mutationFn: async (payload: {
      files: Array<File>;
      isPublic: boolean;
      targetRoles: Array<string>;
    }): Promise<BulkUploadResponse> => {
      if (payload.files.length === 0) {
        throw new Error('Select at least one file to upload');
      }

      const formData = new FormData();
      for (const file of payload.files) {
        formData.append('files', file);
      }
      formData.append(
        'metadata',
        JSON.stringify({ isPublic: payload.isPublic, targetRoles: payload.targetRoles })
      );

      const response = await fetch('/api/resources/bulk-upload', {
        method: 'POST',
        body: await stageFormDataFiles(formData),
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({ error: 'Bulk upload failed' }));
        throw new Error(error.error || 'Bulk upload failed');
      }

      return response.json();
    },
    onSettled: () => {
      void settleOptimistic(queryClient, RESOURCES_FAMILY, [queryKeys.resources.all]);
    },
  });
}
