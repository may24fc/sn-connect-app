'use client';

import * as React from 'react';
import type { AccessLevel, FileStatus, KnowledgeSource } from '../../types/ai-knowledge.types';
import { cn } from '../../utils/cn';
import { KnowledgeBasePanel } from './KnowledgeBasePanel';

export interface AIKnowledgeManagerProps {
  className?: string;
  sources?: Array<KnowledgeSource>;
  isSourcesLoading?: boolean;
  onUploadFiles?: (files: Array<File>) => void;
  onAccessChange?: (sourceId: string, accessLevel: AccessLevel) => void;
  onDeleteSource?: (sourceId: string) => void;
  uploadingFiles?: Array<{ id: string; fileName: string; stage: FileStatus }>;
}

/** Document administration stays here; all conversations live on the AI page. */
export function AIKnowledgeManager({
  className,
  sources: externalSources,
  isSourcesLoading,
  onUploadFiles,
  onAccessChange,
  onDeleteSource,
  uploadingFiles,
}: AIKnowledgeManagerProps): React.ReactNode {
  const [internalSources, setInternalSources] = React.useState<Array<KnowledgeSource>>([]);

  return (
    <div className={cn('flex min-h-0 flex-col rounded-lg border bg-card text-foreground', className)}>
      <KnowledgeBasePanel
        sources={externalSources ?? internalSources}
        onSourcesChange={externalSources ? () => {} : setInternalSources}
        {...(onUploadFiles !== undefined && { onUploadFiles })}
        {...(onAccessChange !== undefined && { onAccessChange })}
        {...(onDeleteSource !== undefined && { onDeleteSource })}
        {...(isSourcesLoading !== undefined && { isLoading: isSourcesLoading })}
        {...(uploadingFiles !== undefined && { uploadingFiles })}
        className="min-h-0 flex-1"
      />
    </div>
  );
}
