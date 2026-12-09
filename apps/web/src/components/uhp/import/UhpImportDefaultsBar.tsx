'use client';

import { UHP_CLIENT_STATUS_VALUES, UHP_CLIENT_TYPE_VALUES } from '@/lib/uhp';
import type { UhpImportDefaults } from '@/lib/uhp-import-client';
import {
  Checkbox,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@hr-portal/ui';
import { UhpSourceSelect } from '../UhpSourceSelect';

// Radix Select can't hold an empty-string item, so "no type" has its own value.
const NO_TYPE = '__no_type__';

function isClientType(value: string): value is (typeof UHP_CLIENT_TYPE_VALUES)[number] {
  return (UHP_CLIENT_TYPE_VALUES as ReadonlyArray<string>).includes(value);
}

function isStatus(value: string): value is UhpImportDefaults['status'] {
  return (UHP_CLIENT_STATUS_VALUES as ReadonlyArray<string>).includes(value);
}

/** Values applied to every new client in the batch. Update rows ignore them (plan §4). */
export function UhpImportDefaultsBar({
  value,
  sourceOptions,
  disabled,
  onChange,
}: {
  value: UhpImportDefaults;
  sourceOptions: ReadonlyArray<string>;
  disabled: boolean;
  onChange: (next: UhpImportDefaults) => void;
}) {
  return (
    <fieldset className="rounded-lg border p-3" disabled={disabled}>
      <legend className="px-1 text-sm font-medium">New clients in this import</legend>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1">
          <Label htmlFor="uhp-import-status">Status</Label>
          <Select
            value={value.status}
            disabled={disabled}
            onValueChange={(next) => {
              if (isStatus(next)) onChange({ ...value, status: next });
            }}
          >
            <SelectTrigger id="uhp-import-status">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {UHP_CLIENT_STATUS_VALUES.map((status) => (
                <SelectItem key={status} value={status}>
                  {status}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="uhp-import-type">Client type</Label>
          <Select
            value={value.clientType ?? NO_TYPE}
            disabled={disabled}
            onValueChange={(next) =>
              onChange({ ...value, clientType: isClientType(next) ? next : null })
            }
          >
            <SelectTrigger id="uhp-import-type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_TYPE}>No type</SelectItem>
              {UHP_CLIENT_TYPE_VALUES.map((type) => (
                <SelectItem key={type} value={type}>
                  {type}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="uhp-import-owner">Lead owner</Label>
          <Input
            id="uhp-import-owner"
            value={value.leadOwner}
            maxLength={300}
            placeholder="No owner"
            disabled={disabled}
            onChange={(event) => onChange({ ...value, leadOwner: event.target.value })}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="uhp-import-source">Source</Label>
          <UhpSourceSelect
            id="uhp-import-source"
            value={value.sourceName}
            options={sourceOptions}
            disabled={disabled}
            onChange={(sourceName) => onChange({ ...value, sourceName })}
          />
        </div>
      </div>
      <div className="mt-3 flex items-start gap-2">
        <Checkbox
          id="uhp-import-reached-out"
          className="mt-0.5"
          checked={value.logInitialOutreach}
          disabled={disabled}
          aria-describedby="uhp-import-reached-out-help"
          onCheckedChange={(checked) =>
            onChange({ ...value, logInitialOutreach: checked === true })
          }
        />
        <div>
          <Label htmlFor="uhp-import-reached-out">Already reached out</Label>
          <p id="uhp-import-reached-out-help" className="text-xs text-muted-foreground">
            Each new client counts as an outreach attempt today. Updated clients are not counted.
          </p>
        </div>
      </div>
    </fieldset>
  );
}
