'use client';

import { BsbApprovalRegister } from '@/components/admin/BsbApprovalRegister';
import { useCanUseAIChat } from '@/contexts/AIChatAccessContext';
import {
  useAISources,
  useDeleteSource,
  useUpdateSource,
  useUploadSource,
} from '@/hooks/useAISources';
import { AIKnowledgeManager, Button, PageTitle } from '@hr-portal/ui';
import type { AccessLevel, FileStatus } from '@hr-portal/ui';
import { useToast } from '@hr-portal/ui';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import * as React from 'react';

interface UploadingFile {
  id: string;
  fileName: string;
  stage: FileStatus;
}

export default function SuperAdminAIKnowledgePage(): React.ReactNode {
  const { data: sourcesResponse, isLoading: isSourcesLoading } = useAISources();
  const uploadSource = useUploadSource();
  const updateSource = useUpdateSource();
  const deleteSource = useDeleteSource();
  const canUseChat = useCanUseAIChat();

  const [uploadingFiles, setUploadingFiles] = React.useState<UploadingFile[]>([]);
  const { addToast } = useToast();

  const sources = sourcesResponse?.data ?? [];

  const handleUploadFiles = React.useCallback(
    async (files: File[]): Promise<void> => {
      await Promise.allSettled(
        files.map(async (file) => {
          const id = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
          setUploadingFiles((prev) => [...prev, { id, fileName: file.name, stage: 'scanning' }]);
          try {
            await uploadSource.mutateAsync({
              file,
              onProgress: (stage) => {
                setUploadingFiles((prev) => prev.map((u) => (u.id === id ? { ...u, stage } : u)));
              },
            });
            addToast({ title: `"${file.name}" uploaded successfully`, variant: 'success' });
          } catch {
            addToast({ title: `Failed to upload "${file.name}"`, variant: 'error' });
          } finally {
            setUploadingFiles((prev) => prev.filter((u) => u.id !== id));
          }
        })
      );
    },
    [uploadSource]
  );

  const handleAccessChange = React.useCallback(
    (sourceId: string, accessLevel: AccessLevel): void => {
      updateSource.mutate({ id: sourceId, accessLevel }, {
        onSuccess: () => addToast({ title: 'Access level updated', variant: 'success' }),
        onError: () => addToast({ title: 'Failed to update access level', variant: 'error' }),
      });
    },
    [updateSource]
  );

  const handleDeleteSource = React.useCallback(
    (sourceId: string): void => {
      deleteSource.mutate(sourceId, {
        onSuccess: () => addToast({ title: 'Source deleted', variant: 'success' }),
        onError: () => addToast({ title: 'Failed to delete source', variant: 'error' }),
      });
    },
    [deleteSource]
  );

  return (
    <div className="h-full flex flex-col overflow-auto p-6">
      <div className="mb-4 flex-shrink-0">
        {canUseChat ? (
          <Button
            asChild
            variant="ghost"
            size="sm"
            className="-ml-2 mb-2 text-muted-foreground hover:text-foreground"
          >
            <Link href="/ai-chat">
              <ArrowLeft className="mr-1 h-4 w-4" aria-hidden="true" />
              Back to AI assistant
            </Link>
          </Button>
        ) : null}
        <PageTitle>AI Knowledge Base</PageTitle>
        <p className="mt-1 text-sm text-muted-foreground">
          Manage policy documents used by the AI assistant
        </p>
      </div>
      <div data-testid="ai-knowledge-manager" className="h-[65vh] min-h-[520px] shrink-0 overflow-hidden">
      <AIKnowledgeManager
        className="h-full"
        sources={sources}
        isSourcesLoading={isSourcesLoading}
        onUploadFiles={handleUploadFiles}
        onAccessChange={handleAccessChange}
        onDeleteSource={handleDeleteSource}
        uploadingFiles={uploadingFiles}
      />
      </div>
      <BsbApprovalRegister />
    </div>
  );
}
