import { ConfirmActionDialog } from '@/components/ConfirmActionDialog';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

function Harness({ triggerDisabledWhenOpen = false }) {
  const [open, setOpen] = useState(false);
  const [disabled, setDisabled] = useState(false);
  return (
    <main>
      <section>
        <button
          type="button"
          onClick={() => {
            setOpen(true);
            setDisabled(triggerDisabledWhenOpen);
          }}
          disabled={disabled}
        >
          Trigger
        </button>
        <button type="button">Neighbour</button>
      </section>
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete thing"
        description="Delete the thing?"
        confirmLabel="Delete"
        onConfirm={() => setOpen(false)}
      />
    </main>
  );
}

function Unmounting() {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(true);
  return (
    <main>
      {shown ? (
        <button type="button" onClick={() => setOpen(true)}>
          Trigger
        </button>
      ) : null}
      <ConfirmActionDialog
        open={open}
        onOpenChange={setOpen}
        title="Delete thing"
        description="Delete the thing?"
        confirmLabel="Delete"
        onConfirm={() => {
          setShown(false);
          setOpen(false);
        }}
      />
    </main>
  );
}

describe('ConfirmActionDialog focus restore', () => {
  it('returns focus to the trigger after Escape', async () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Trigger' });
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByText('Delete the thing?');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('falls back to a focusable neighbour when the trigger is disabled', async () => {
    render(<Harness triggerDisabledWhenOpen />);
    const trigger = screen.getByRole('button', { name: 'Trigger' });
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByText('Delete the thing?');
    expect(trigger).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Neighbour' })).toHaveFocus());
  });

  it('falls back to main when the trigger was removed', async () => {
    render(<Unmounting />);
    const trigger = screen.getByRole('button', { name: 'Trigger' });
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByText('Delete the thing?');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });
});
